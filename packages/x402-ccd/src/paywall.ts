// Seller side: a Hono middleware that puts a route behind an x402 v2 payment
// on Concordium and, optionally, behind a fresh credential proof carried in the
// `concordium-credential-proof` extension.
//
// Order of checks for a paid request (any failure ends the request, nothing is
// settled, and the handler never runs):
//   1. decode PAYMENT-SIGNATURE, check it accepts exactly our requirements
//   2. identity: redeem the single-use challenge and check its binding
//   3. refuse a signed payment this process has already seen
//   4. facilitator /verify (authenticates the payer, checks the 9 scheme rules)
//   5. identity: the injected `verify(presentation, challenge)` callback
//   6. facilitator /settle (sponsor signs, submits, waits for finalization)
//   7. handler runs with `c.get('x402')`; PAYMENT-RESPONSE is attached
//
// Settlement happens before the handler runs, so requirements advertise
// `extra.paymentFlow: "upfront"` (x402 v2 §6.1).

import { createHash, randomBytes } from 'node:crypto';
import type { Context, MiddlewareHandler } from 'hono';
import { createMiddleware } from 'hono/factory';
import { AccountAddress } from '@concordium/web-sdk';
import { getExplorerTxUrl } from '@x402/concordium';
import { decodePaymentSignatureHeader, encodePaymentRequiredHeader, encodePaymentResponseHeader } from '@x402/core/http';
import type { Network, PaymentPayload, PaymentRequired, PaymentRequirements, SettleResponse, VerifyResponse } from '@x402/core/types';
import { MemoryChallengeStore, type ChallengeStore } from './challenge-store.ts';
import { FacilitatorUnavailableError } from './errors.ts';
import {
  CREDENTIAL_PROOF,
  bindingFor,
  buildCredentialProofExtension,
  deriveChallenge,
  readPresentedProof,
  sameChallenge,
  withoutCredentialProof,
  type PresentedProof,
} from './extension.ts';
import { FacilitatorClient } from './facilitator-client.ts';
import type { AssetAmount } from './guard.ts';

export interface IdentityVerdict {
  ok: boolean;
  /** Machine-readable reason, returned to the client on rejection. */
  reason?: string;
  /** Verified claims, handed to the route handler as `c.get('x402').claims`. */
  claims?: unknown;
}

export interface IdentityContext {
  /** Payer account, already authenticated by the facilitator's signature check. */
  payer: string;
  resource: string;
  requirement: PaymentRequirements;
}

export interface ProofRequirement {
  /** What the payer must prove. Opaque to the transport; passed through to the client. */
  statements: unknown;
  /** Accepted credential registries/issuers. Opaque to the transport. */
  registries?: unknown[];
}

export interface IdentityRequirement {
  /** Fixed, or resolved per request (e.g. by the quote's section). */
  requirement: ProofRequirement | ((c: Context) => ProofRequirement | Promise<ProofRequirement>);
  /**
   * Verifies a presentation against the challenge it must have been made for.
   * Throwing or timing out refuses the request (fail closed).
   */
  verify: (presentation: unknown, challenge: string, context: IdentityContext) => Promise<IdentityVerdict>;
  /** Challenge lifetime. Default 120 s. */
  challengeTtlSeconds?: number;
  /** Default 20 s. */
  verifyTimeoutMs?: number;
  /** Default: in-process store. Use a shared store when running several instances. */
  store?: ChallengeStore;
}

export interface PaywallOptions {
  facilitatorUrl: string;
  facilitatorApiKey?: string;
  network: Network;
  /**
   * Recipient account. A function lets one route pay different accounts per
   * request (e.g. the box office for primary sales, the selling agent for resales).
   */
  payTo: string | ((c: Context) => string | Promise<string>);
  /** Atomic units. A function lets one route price per request (e.g. per match). */
  price: AssetAmount | ((c: Context) => AssetAmount | Promise<AssetAmount>);
  description?: string;
  mimeType?: string;
  /** Upper bound on payment transaction expiry. Default 60 s. */
  maxTimeoutSeconds?: number;
  identity?: IdentityRequirement;
  /** Public URL of the resource when behind a proxy. Default: the request URL. */
  resourceUrl?: (c: Context) => string;
  /** Reuse one facilitator client (and its /supported cache) across routes. */
  facilitator?: FacilitatorClient;
  /** Transport for the facilitator client created here. */
  fetch?: typeof fetch;
  onEvent?: (event: PaywallEvent) => void;
}

export interface PaidRequest {
  payer: string;
  transaction: string;
  network: Network;
  asset: string;
  amount: string;
  payTo: string;
  explorerUrl?: string;
  claims?: unknown;
  settlement: SettleResponse;
  timings: { verifyMs: number; identityMs?: number; settleMs: number; totalMs: number };
}

export type X402Env = { Variables: { x402: PaidRequest } };

export type PaywallErrorCode =
  | 'payment_required'
  | 'invalid_payment_header'
  | 'invalid_x402_version'
  | 'accepted_requirements_mismatch'
  | 'payment_replayed'
  | 'credential_proof_required'
  | 'credential_proof_malformed'
  | 'credential_presentation_missing'
  | 'credential_challenge_unknown'
  | 'credential_challenge_replayed'
  | 'credential_challenge_expired'
  | 'credential_challenge_mismatch'
  | 'credential_proof_rejected'
  | 'credential_verification_unavailable'
  | 'facilitator_unavailable'
  | 'settlement_unknown'
  | 'paywall_misconfigured'
  | (string & {});

export type PaywallEvent =
  | { type: 'payment_required'; resource: string; code: PaywallErrorCode }
  | { type: 'refused'; resource: string; status: number; code: PaywallErrorCode; payer?: string; detail?: string }
  | { type: 'settled'; resource: string; payer: string; transaction: string; timings: PaidRequest['timings'] };

/** Remembers payment payloads seen recently so the same signed payment is processed at most once. */
class RecentSet {
  private readonly items = new Map<string, number>();
  constructor(
    private readonly ttlMs: number,
    private readonly max: number,
  ) {}

  /** Returns false when `key` was already present. */
  add(key: string, now = Date.now()): boolean {
    for (const [k, expires] of this.items) {
      if (expires > now) break;
      this.items.delete(k);
    }
    if (this.items.has(key)) return false;
    this.items.set(key, now + this.ttlMs);
    if (this.items.size > this.max) this.items.delete(this.items.keys().next().value!);
    return true;
  }
}

class TimeoutError extends Error {}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new TimeoutError(`timed out after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const AMOUNT_RE = /^[1-9]\d*$/;

function acceptedMatches(accepted: unknown, required: PaymentRequirements): boolean {
  const a = accepted as Partial<PaymentRequirements> | undefined;
  return (
    !!a &&
    a.scheme === required.scheme &&
    a.network === required.network &&
    a.amount === required.amount &&
    a.asset === required.asset &&
    a.payTo === required.payTo &&
    a.maxTimeoutSeconds === required.maxTimeoutSeconds &&
    a.extra?.feePayer === required.extra.feePayer &&
    a.extra?.paymentFlow === required.extra.paymentFlow
  );
}

function isAccountAddress(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    AccountAddress.fromBase58(value);
    return true;
  } catch {
    return false;
  }
}

/** Per-request terms, resolved once and used for the 402, the challenge, the match and settlement. */
interface Terms {
  requirement: PaymentRequirements;
  proof?: ProofRequirement;
}

export function paywall(options: PaywallOptions): MiddlewareHandler<X402Env> {
  if (!options.network.startsWith('ccd:')) throw new TypeError('paywall: network must be a Concordium CAIP-2 id');
  if (typeof options.payTo !== 'function' && !isAccountAddress(options.payTo)) {
    throw new TypeError('paywall: payTo must be a Concordium account address');
  }
  if (options.identity && typeof options.identity.verify !== 'function') {
    throw new TypeError('paywall: identity.verify must be a function');
  }

  const facilitator =
    options.facilitator ?? new FacilitatorClient({ url: options.facilitatorUrl, apiKey: options.facilitatorApiKey, fetch: options.fetch });
  const identity = options.identity;
  const store = identity?.store ?? new MemoryChallengeStore();
  const challengeTtl = identity?.challengeTtlSeconds ?? 120;
  const verifyTimeoutMs = identity?.verifyTimeoutMs ?? 20_000;
  const maxTimeoutSeconds = options.maxTimeoutSeconds ?? 60;
  const seenPayments = new RecentSet(15 * 60_000, 100_000);
  const emit = (event: PaywallEvent) => {
    try {
      options.onEvent?.(event);
    } catch {
      // observers never affect the payment decision
    }
  };

  async function termsFor(c: Context): Promise<Terms> {
    const price = typeof options.price === 'function' ? await options.price(c) : options.price;
    if (!price || typeof price.asset !== 'string' || !price.asset || typeof price.amount !== 'string' || !AMOUNT_RE.test(price.amount)) {
      throw new TypeError('paywall: price must be { asset, amount } with a positive integer amount in atomic units');
    }
    const payTo = typeof options.payTo === 'function' ? await options.payTo(c) : options.payTo;
    if (!isAccountAddress(payTo)) throw new TypeError('paywall: payTo must resolve to a Concordium account address');

    let proof: ProofRequirement | undefined;
    if (identity) {
      proof = typeof identity.requirement === 'function' ? await identity.requirement(c) : identity.requirement;
      if (!proof || proof.statements === undefined) throw new TypeError('paywall: identity.requirement must provide statements');
    }

    const feePayer = await facilitator.feePayer(options.network);
    return {
      requirement: {
        scheme: 'exact',
        network: options.network,
        amount: price.amount,
        asset: price.asset,
        payTo,
        maxTimeoutSeconds,
        extra: { feePayer, paymentFlow: 'upfront' },
      },
      proof,
    };
  }

  async function paymentRequired({ requirement, proof }: Terms, resource: string, code: PaywallErrorCode): Promise<PaymentRequired> {
    const body: PaymentRequired = {
      x402Version: 2,
      error: code,
      resource: { url: resource, description: options.description, mimeType: options.mimeType ?? 'application/json' },
      accepts: [requirement],
    };
    if (proof) {
      const nonce = randomBytes(16).toString('base64url');
      const expiresAt = Math.floor(Date.now() / 1000) + challengeTtl;
      const challenge = deriveChallenge(bindingFor(requirement, resource, nonce, expiresAt));
      await store.put({ nonce, challenge, expiresAt });
      body.extensions = {
        [CREDENTIAL_PROOF]: buildCredentialProofExtension({
          challenge,
          nonce,
          expiresAt,
          statements: proof.statements,
          registries: proof.registries,
        }),
      };
    }
    return body;
  }

  return createMiddleware<X402Env>(async (c, next) => {
    const started = performance.now();
    const resource = options.resourceUrl?.(c) ?? c.req.url;
    const elapsed = (since: number) => Math.round(performance.now() - since);

    const refuse = (status: 400 | 403 | 409 | 500 | 502 | 503 | 504, code: PaywallErrorCode, extra: Record<string, unknown> = {}, payer?: string) => {
      emit({ type: 'refused', resource, status, code, payer, detail: typeof extra.reason === 'string' ? extra.reason : undefined });
      return c.json({ error: code, ...extra }, status);
    };

    let terms: Terms;
    try {
      terms = await termsFor(c);
    } catch (error) {
      if (error instanceof FacilitatorUnavailableError) return refuse(503, 'facilitator_unavailable');
      return refuse(500, 'paywall_misconfigured');
    }
    const { requirement } = terms;

    const challengeAgain = async (code: PaywallErrorCode, payer?: string, detail?: string) => {
      const body = await paymentRequired(terms, resource, code);
      emit(code === 'payment_required' ? { type: 'payment_required', resource, code } : { type: 'refused', resource, status: 402, code, payer, detail });
      c.header('PAYMENT-REQUIRED', encodePaymentRequiredHeader(body));
      return c.json(detail ? { ...body, reason: detail } : body, 402);
    };

    const header = c.req.header('payment-signature');
    if (!header) return challengeAgain('payment_required');

    let payload: PaymentPayload;
    try {
      payload = decodePaymentSignatureHeader(header);
    } catch {
      return refuse(400, 'invalid_payment_header');
    }
    if (payload.x402Version !== 2) return refuse(400, 'invalid_x402_version');
    if (typeof payload.payload !== 'object' || payload.payload === null) return refuse(400, 'invalid_payment_header');
    if (!acceptedMatches(payload.accepted, requirement)) return challengeAgain('accepted_requirements_mismatch');

    // Identity, local part: redeem the challenge before anything leaves this process.
    let proof: PresentedProof | undefined;
    if (identity) {
      const presented = readPresentedProof(payload);
      if (!presented.ok) {
        if (presented.reason === 'credential_proof_malformed') return refuse(400, presented.reason, { reason: presented.detail });
        return challengeAgain(presented.reason);
      }
      const taken = await store.take(presented.value.info.nonce, Math.floor(Date.now() / 1000));
      if (!taken.ok) return challengeAgain(taken.reason);
      const expected = deriveChallenge(bindingFor(requirement, resource, taken.record.nonce, taken.record.expiresAt));
      if (!sameChallenge(expected, taken.record.challenge) || !sameChallenge(presented.value.info.challenge, taken.record.challenge)) {
        return challengeAgain('credential_challenge_mismatch');
      }
      proof = presented.value;
    }

    // From here on this signed payment is spent as far as this process is concerned.
    const fingerprint = createHash('sha256').update(JSON.stringify(payload.payload)).digest('hex');
    if (!seenPayments.add(fingerprint)) return refuse(409, 'payment_replayed');

    // The facilitator does not need the presentation.
    const forwarded: PaymentPayload = { ...payload, extensions: withoutCredentialProof(payload.extensions) };
    if (!forwarded.extensions) delete forwarded.extensions;

    const verifyStarted = performance.now();
    let verified: VerifyResponse;
    try {
      verified = await facilitator.verify(forwarded, requirement);
    } catch {
      return refuse(502, 'facilitator_unavailable');
    }
    const verifyMs = elapsed(verifyStarted);
    if (!verified.isValid || !verified.payer) {
      return challengeAgain(verified.invalidReason || 'payment_invalid', verified.payer, verified.invalidMessage);
    }
    const payer = verified.payer;

    let claims: unknown;
    let identityMs: number | undefined;
    if (identity && proof) {
      const identityStarted = performance.now();
      let verdict: IdentityVerdict;
      try {
        verdict = await withTimeout(
          Promise.resolve().then(() => identity.verify(proof.presentation, proof.info.challenge, { payer, resource, requirement })),
          verifyTimeoutMs,
        );
      } catch {
        return refuse(503, 'credential_verification_unavailable', {}, payer);
      }
      identityMs = elapsed(identityStarted);
      if (!verdict || verdict.ok !== true) {
        return refuse(403, 'credential_proof_rejected', { reason: verdict?.reason ?? 'rejected' }, payer);
      }
      claims = verdict.claims;
    }

    const settleStarted = performance.now();
    let settlement: SettleResponse;
    try {
      settlement = await facilitator.settle(forwarded, requirement);
    } catch (error) {
      const timedOut = error instanceof FacilitatorUnavailableError && error.timedOut;
      return refuse(timedOut ? 504 : 502, timedOut ? 'settlement_unknown' : 'facilitator_unavailable', {}, payer);
    }
    const settleMs = elapsed(settleStarted);

    if (!settlement.success || !settlement.transaction || (settlement.payer && settlement.payer !== payer)) {
      const code = settlement.success ? 'settlement_payer_mismatch' : settlement.errorReason || 'settlement_failed';
      emit({ type: 'refused', resource, status: 402, code, payer, detail: settlement.errorMessage });
      c.header('PAYMENT-RESPONSE', encodePaymentResponseHeader(settlement));
      return c.json({ x402Version: 2, error: code, transaction: settlement.transaction || undefined, network: settlement.network }, 402);
    }

    const timings = { verifyMs, identityMs, settleMs, totalMs: elapsed(started) };
    c.set('x402', {
      payer,
      transaction: settlement.transaction,
      network: requirement.network,
      asset: requirement.asset,
      amount: requirement.amount,
      payTo: requirement.payTo,
      explorerUrl: getExplorerTxUrl(requirement.network, settlement.transaction),
      claims,
      settlement,
      timings,
    });
    emit({ type: 'settled', resource, payer, transaction: settlement.transaction, timings });

    await next();
    c.header('PAYMENT-RESPONSE', encodePaymentResponseHeader(settlement));
  });
}
