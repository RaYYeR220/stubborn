// Agent side: a fetch wrapper that pays x402 v2 "exact" requirements on
// Concordium, within a hard spending cap, and answers the seller's
// `concordium-credential-proof` challenge through an injected prover.
//
// It pays at most once per call and never retries a payment. Every refusal
// happens before anything is signed and throws X402ClientError.

import { AccountAddress, type AccountSigner } from '@concordium/web-sdk';
import { CONCORDIUM_TESTNET_CAIP2, getExplorerTxUrl } from '@x402/concordium';
import { decodePaymentRequiredHeader, decodePaymentResponseHeader, encodePaymentSignatureHeader } from '@x402/core/http';
import type { Network, PaymentPayload, PaymentRequired, PaymentRequirements, SettleResponse } from '@x402/core/types';
import { X402ClientError } from './errors.ts';
import { checkChallengeBinding, readCredentialProofExtension, type CredentialProofInfo } from './extension.ts';
import { checkMaxAmount, selectRequirement, type AssetAmount } from './guard.ts';
import { assemblePaymentPayload, createSchemePayload, type Payer } from './payment.ts';

export interface X402FetchOptions {
  account: string | AccountAddress.Type;
  signer: AccountSigner;
  /** Hard cap per request. A requirement above it, or in another asset, is refused. */
  maxAmount: AssetAmount;
  /** Default: Concordium testnet. */
  network?: Network;
  /**
   * Produces a verifiable presentation for the seller's challenge. Called only
   * after the challenge has been checked to belong to this exact payment.
   */
  fulfilIdentity?: (ext: CredentialProofInfo, requirement: PaymentRequirements) => Promise<unknown>;
  fetch?: typeof fetch;
  grpcUrl?: string;
  useTls?: boolean;
}

export interface PayCallOptions {
  /** Bind the payment on chain to e.g. an order id (CCD transferWithMemo / PLT CborMemo). */
  memo?: string;
  /** Tighter cap for this call only. */
  maxAmount?: AssetAmount;
}

export interface X402FetchResult {
  response: Response;
  /** True when a payment was sent and the seller reported successful settlement. */
  paid: boolean;
  requirement?: PaymentRequirements;
  /** Decoded PAYMENT-RESPONSE, success or failure. */
  settlement?: SettleResponse;
  transaction?: string;
  explorerUrl?: string;
  timings: { identityMs?: number; signMs?: number; paidRequestMs?: number; totalMs: number };
}

export type X402Fetch = (input: string | URL | Request, init?: RequestInit, call?: PayCallOptions) => Promise<X402FetchResult>;

async function readPaymentRequired(response: Response): Promise<PaymentRequired> {
  const header = response.headers.get('payment-required');
  if (header) {
    try {
      return decodePaymentRequiredHeader(header);
    } catch {
      throw new X402ClientError('invalid_payment_required', 'PAYMENT-REQUIRED header is not valid base64 JSON');
    }
  }
  try {
    const body = (await response.clone().json()) as PaymentRequired;
    if (body?.x402Version === 2 && Array.isArray(body.accepts)) return body;
  } catch {
    // fall through
  }
  throw new X402ClientError('invalid_payment_required', '402 without a PaymentRequired object');
}

function readSettlement(response: Response): SettleResponse | undefined {
  const header = response.headers.get('payment-response');
  if (!header) return undefined;
  try {
    return decodePaymentResponseHeader(header);
  } catch {
    return undefined;
  }
}

/**
 * Resolves what to pay and with which presentation, or throws. Exposed so
 * callers can build a payment by hand (e.g. to test a seller's refusals).
 */
export async function preparePayment(input: {
  paymentRequired: PaymentRequired;
  payer: Payer;
  network: Network;
  maxAmount: AssetAmount;
  fulfilIdentity?: X402FetchOptions['fulfilIdentity'];
  memo?: string;
  now?: () => number;
}): Promise<{ payload: PaymentPayload; requirement: PaymentRequirements; identityMs?: number; signMs: number }> {
  const { paymentRequired, maxAmount } = input;
  const now = input.now ?? Date.now;

  const requirement = selectRequirement(paymentRequired, { network: input.network, asset: maxAmount.asset });
  if (!requirement) {
    throw new X402ClientError('no_acceptable_requirement', `no exact ${maxAmount.asset} requirement on ${input.network}`);
  }
  const cap = checkMaxAmount(requirement, maxAmount);
  if (!cap.ok) {
    throw new X402ClientError(cap.reason, `requested ${requirement.amount} ${requirement.asset}, cap ${maxAmount.amount} ${maxAmount.asset}`, {
      requested: { asset: requirement.asset, amount: requirement.amount },
      max: maxAmount,
    });
  }

  let presentation: unknown;
  let identityMs: number | undefined;
  const ext = readCredentialProofExtension(paymentRequired.extensions);
  if (ext) {
    if (!ext.ok) throw new X402ClientError('credential_proof_malformed', ext.reason);
    if (!input.fulfilIdentity) throw new X402ClientError('credential_proof_unsupported', 'seller requires a credential proof');
    const info = ext.value.info;
    const resource = paymentRequired.resource?.url ?? '';
    const bound = checkChallengeBinding(info, requirement, resource, Math.floor(now() / 1000));
    if (bound) throw new X402ClientError(bound);

    const started = performance.now();
    try {
      presentation = await input.fulfilIdentity(info, requirement);
    } catch (error) {
      throw new X402ClientError('credential_proof_unavailable', (error as Error)?.message ?? 'prover failed');
    }
    identityMs = Math.round(performance.now() - started);
    if (presentation === undefined || presentation === null || presentation === '') {
      throw new X402ClientError('credential_proof_unavailable', 'prover returned nothing');
    }
    if (Math.floor(now() / 1000) >= info.expiresAt) throw new X402ClientError('credential_challenge_expired', 'challenge expired while proving');
  }

  const signStarted = performance.now();
  let schemePayload: Record<string, unknown>;
  try {
    schemePayload = await createSchemePayload(input.payer, requirement, input.memo);
  } catch (error) {
    throw new X402ClientError('payment_creation_failed', (error as Error)?.message);
  }
  const signMs = Math.round(performance.now() - signStarted);

  return { payload: assemblePaymentPayload({ paymentRequired, requirement, schemePayload, presentation }), requirement, identityMs, signMs };
}

export function x402Fetch(options: X402FetchOptions): X402Fetch {
  const fetchImpl = options.fetch ?? fetch;
  const network = options.network ?? CONCORDIUM_TESTNET_CAIP2;
  const payer: Payer = {
    account: typeof options.account === 'string' ? AccountAddress.fromBase58(options.account) : options.account,
    signer: options.signer,
    grpcUrl: options.grpcUrl,
    useTls: options.useTls,
  };

  return async (input, init, call = {}) => {
    const started = performance.now();
    const elapsed = () => Math.round(performance.now() - started);
    const base = new Request(input, init);
    if (base.body && init?.body instanceof ReadableStream) {
      throw new X402ClientError('request_body_not_replayable', 'stream bodies cannot be resent after a 402');
    }

    const first = await fetchImpl(base.clone());
    if (first.status !== 402) return { response: first, paid: false, timings: { totalMs: elapsed() } };

    let paymentRequired: PaymentRequired;
    try {
      paymentRequired = await readPaymentRequired(first);
    } finally {
      await first.body?.cancel().catch(() => {});
    }
    const maxAmount = call.maxAmount ?? options.maxAmount;
    if (call.maxAmount) {
      const inner = checkMaxAmount(call.maxAmount, options.maxAmount);
      if (!inner.ok) throw new X402ClientError(inner.reason, 'per-call cap must not exceed the configured cap');
    }

    const prepared = await preparePayment({
      paymentRequired,
      payer,
      network,
      maxAmount,
      fulfilIdentity: options.fulfilIdentity,
      memo: call.memo,
    });

    const headers = new Headers(base.headers);
    headers.set('PAYMENT-SIGNATURE', encodePaymentSignatureHeader(prepared.payload));
    const paidStarted = performance.now();
    const response = await fetchImpl(new Request(base, { headers }));
    const paidRequestMs = Math.round(performance.now() - paidStarted);

    const settlement = readSettlement(response);
    const paid = response.ok && settlement?.success === true && !!settlement.transaction;
    return {
      response,
      paid,
      requirement: prepared.requirement,
      settlement,
      transaction: settlement?.transaction || undefined,
      explorerUrl: settlement?.transaction ? getExplorerTxUrl(network, settlement.transaction) : undefined,
      timings: { identityMs: prepared.identityMs, signMs: prepared.signMs, paidRequestMs, totalMs: elapsed() },
    };
  };
}
