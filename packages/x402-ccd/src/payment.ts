// Builds the x402 PaymentPayload for a Concordium `exact` requirement.
//
// Without a memo this delegates to the stock ExactConcordiumScheme client from
// @x402/concordium. With a memo it builds the same sponsored V1 transaction
// itself, as a CCD `transferWithMemo` (or a PLT transfer carrying a CborMemo),
// because the stock client always sends `memo: undefined`. The facilitator's
// rule 6 accepts SimpleTransferWithMemo for CCD, and its PLT checks only look
// at recipient and amount, so both settle through an unmodified facilitator.

import { ConcordiumGRPCNodeClient, credentials } from '@concordium/web-sdk/nodejs';
import {
  AccountAddress,
  Cbor,
  CborAccountAddress,
  CborMemo,
  CcdAmount,
  DataBlob,
  TokenAmount,
  TokenId,
  TokenOperationType,
  TransactionExpiry,
  type AccountSigner,
} from '@concordium/web-sdk';
import { Transaction } from '@concordium/web-sdk/transactions';
import { getConcordiumGrpcUrl, parseGrpcUrl } from '@x402/concordium';
import { ExactConcordiumScheme } from '@x402/concordium/exact/client';
import type { PaymentPayload, PaymentRequired, PaymentRequirements } from '@x402/core/types';
import { CREDENTIAL_PROOF } from './extension.ts';

export interface Payer {
  account: AccountAddress.Type;
  signer: AccountSigner;
  /** host:port override for the node used to read the payer's nonce. */
  grpcUrl?: string;
  useTls?: boolean;
}

/** Largest memo a Concordium transfer can carry, in bytes (after CBOR encoding). */
export const MAX_MEMO_BYTES = 256;

/** CBOR text-string encoding of a memo, the convention wallets and explorers decode. */
export function encodeMemo(memo: string): Uint8Array {
  const textBytes = Buffer.byteLength(memo, 'utf8');
  const encodedBytes = textBytes + (textBytes < 24 ? 1 : textBytes < 256 ? 2 : 3);
  if (encodedBytes > MAX_MEMO_BYTES) {
    throw new RangeError(`memo is ${encodedBytes} bytes once encoded; the limit is ${MAX_MEMO_BYTES}`);
  }
  return CborMemo.fromString(memo).content;
}

/** BigInts in the SDK's transaction JSON become numbers (or strings if unsafe), as the stock client does. */
function toJsonSafe(value: unknown): unknown {
  if (typeof value === 'bigint') {
    return value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER) ? value.toString() : Number(value);
  }
  if (Array.isArray(value)) return value.map(toJsonSafe);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, toJsonSafe(v)]));
  }
  return value;
}

function grpcFor(payer: Payer, requirement: PaymentRequirements): ConcordiumGRPCNodeClient {
  const [host, port] = parseGrpcUrl(payer.grpcUrl ?? getConcordiumGrpcUrl(requirement.network));
  const creds = payer.useTls === false ? credentials.createInsecure() : credentials.createSsl();
  return new ConcordiumGRPCNodeClient(host, port, creds, { timeout: 15_000 });
}

async function buildWithMemo(payer: Payer, requirement: PaymentRequirements, memo: string): Promise<Record<string, unknown>> {
  const feePayer = requirement.extra?.feePayer;
  if (typeof feePayer !== 'string' || !feePayer) throw new Error('requirements.extra.feePayer is required');
  if (!Number.isInteger(requirement.maxTimeoutSeconds) || requirement.maxTimeoutSeconds <= 5) {
    throw new Error('requirements.maxTimeoutSeconds must be an integer greater than 5');
  }
  const memoBytes = encodeMemo(memo);
  const grpc = grpcFor(payer, requirement);
  const { nonce } = await grpc.getNextAccountNonce(payer.account);
  const metadata = {
    sender: payer.account,
    nonce,
    expiry: TransactionExpiry.fromEpochSeconds(Math.floor(Date.now() / 1000) + requirement.maxTimeoutSeconds - 5),
  };
  const recipient = AccountAddress.fromBase58(requirement.payTo);
  const sponsor = AccountAddress.fromBase58(feePayer);

  let signable;
  if (requirement.asset.toUpperCase() === 'CCD') {
    signable = Transaction.transfer({ toAddress: recipient, amount: CcdAmount.fromMicroCcd(BigInt(requirement.amount)) }, new DataBlob(memoBytes.slice().buffer as ArrayBuffer))
      .addMetadata(metadata)
      .addSponsor(sponsor)
      .build();
  } else {
    // Decimals come from the chain, never from the seller.
    const tokenId = TokenId.fromString(requirement.asset);
    const { decimals } = (await grpc.getTokenInfo(tokenId)).state;
    const operations = Cbor.encode([
      {
        [TokenOperationType.Transfer]: {
          amount: TokenAmount.create(BigInt(requirement.amount), decimals),
          recipient: CborAccountAddress.fromAccountAddress(recipient),
          memo: CborMemo.fromString(memo),
        },
      },
    ]);
    signable = Transaction.tokenUpdate({ tokenId, operations }).addMetadata(metadata).addSponsor(sponsor).build();
  }

  const signed = await Transaction.sign(signable as Transaction.Signable, payer.signer);
  return { signedTransaction: toJsonSafe(Transaction.toJSON(signed)) };
}

/** The scheme-specific `payload` object: `{ signedTransaction }`, signed by the payer only. */
export async function createSchemePayload(payer: Payer, requirement: PaymentRequirements, memo?: string): Promise<Record<string, unknown>> {
  if (memo !== undefined) return buildWithMemo(payer, requirement, memo);
  const scheme = new ExactConcordiumScheme(
    { accountAddress: payer.account, signer: payer.signer },
    { grpcUrl: payer.grpcUrl, useTls: payer.useTls },
  );
  const { payload } = await scheme.createPaymentPayload(2, requirement);
  return payload;
}

/**
 * Assembles the PaymentPayload. Server extensions are echoed unchanged
 * (x402 v2 §5.1.2); for ours the presentation is appended to `info`.
 */
export function assemblePaymentPayload(input: {
  paymentRequired: PaymentRequired;
  requirement: PaymentRequirements;
  schemePayload: Record<string, unknown>;
  presentation?: unknown;
}): PaymentPayload {
  const { paymentRequired, requirement, schemePayload, presentation } = input;
  const payload: PaymentPayload = {
    x402Version: 2,
    resource: paymentRequired.resource,
    accepted: requirement,
    payload: schemePayload,
  };
  const extensions: Record<string, unknown> = { ...(paymentRequired.extensions ?? {}) };
  const ours = extensions[CREDENTIAL_PROOF] as { info?: Record<string, unknown>; schema?: unknown } | undefined;
  if (ours && presentation !== undefined) {
    extensions[CREDENTIAL_PROOF] = { ...ours, info: { ...ours.info, presentation } };
  }
  if (Object.keys(extensions).length > 0) payload.extensions = extensions;
  return payload;
}
