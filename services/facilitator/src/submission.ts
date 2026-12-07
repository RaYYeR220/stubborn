// Idempotent submission of a fully signed payment.
//
// A signed Concordium transaction is identified by its hash and can only be
// included once (it consumes the sender's nonce), so resending the same bytes
// is safe. The stock signer sends once and reports `submission_failed` with no
// transaction hash on any transport error, e.g. an HTTP 502 from the public
// testnet gRPC load balancer, even though the node may already hold the
// transaction. Here the hash is computed locally first, transport errors are
// retried, a "duplicate" answer counts as submitted, and if every attempt
// fails in transit the hash is still returned so finalization tracking can
// settle the question (ending in `settlement_pending` if it cannot).

import { createHash } from 'node:crypto';
import { TransactionHash, isRpcError } from '@concordium/web-sdk';
import { Transaction } from '@concordium/web-sdk/transactions';

export interface TransactionSender {
  sendTransaction(transaction: Transaction.Finalized): Promise<TransactionHash.Type>;
}

export type SubmitErrorKind = 'duplicate' | 'rejected' | 'transient';

/** Codes after which the node may or may not hold the transaction. */
const TRANSIENT_CODES = new Set(['UNAVAILABLE', 'DEADLINE_EXCEEDED', 'INTERNAL', 'UNKNOWN', 'ABORTED', 'RESOURCE_EXHAUSTED', 'CANCELLED']);

export function classifySubmitError(error: unknown): SubmitErrorKind {
  const message = error instanceof Error ? error.message : String(error);
  const code = isRpcError(error) ? error.code : (error as { code?: unknown } | null)?.code;
  if (code === 'ALREADY_EXISTS' || /duplicate/i.test(message)) return 'duplicate';
  if (typeof code === 'string' && TRANSIENT_CODES.has(code)) return 'transient';
  if (/Received HTTP status code 5\d\d|ECONNRESET|ETIMEDOUT|socket hang up|timed? ?out/i.test(message)) return 'transient';
  return 'rejected';
}

export interface SubmitOptions {
  attempts?: number;
  backoffMs?: number;
  sleep?: (ms: number) => Promise<void>;
  onRetry?: (info: { attempt: number; error: string; kind: SubmitErrorKind }) => void;
}

export type SubmitResult = {
  hash: string;
  outcome: 'accepted' | 'duplicate' | 'ambiguous';
  attempts: number;
  lastError?: string;
  /** Set when the node's hash differs from the locally computed one; the node's hash wins. */
  localHash?: string;
};

/**
 * The hash the node assigns. For version 1 (sponsored) transactions the node
 * hashes the whole block item, including its kind byte; web-sdk 12.1.0's
 * `Transaction.getAccountTransactionHash` leaves that byte out and so returns
 * a hash the node never reports for V1. Verified against testnet.
 */
export function transactionHashOf(transaction: Transaction.Finalized): string {
  if (transaction.version === 1) {
    return createHash('sha256').update(Transaction.serializeBlockItem(transaction)).digest('hex');
  }
  return Buffer.from(Transaction.getAccountTransactionHash(transaction)).toString('hex');
}

/** Sends the transaction; throws only when the node definitively rejected it. */
export async function submitIdempotently(sender: TransactionSender, transaction: Transaction.Finalized, options: SubmitOptions = {}): Promise<SubmitResult> {
  const hash = transactionHashOf(transaction);
  const attempts = options.attempts ?? 3;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let lastError: string | undefined;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    let sent: string;
    try {
      sent = TransactionHash.toHexString(await sender.sendTransaction(transaction));
    } catch (error) {
      const kind = classifySubmitError(error);
      lastError = error instanceof Error ? error.message : String(error);
      if (kind === 'duplicate') return { hash, outcome: 'duplicate', attempts: attempt, lastError };
      if (kind === 'rejected') throw error;
      options.onRetry?.({ attempt, error: lastError, kind });
      if (attempt < attempts) await sleep((options.backoffMs ?? 500) * attempt);
      continue;
    }
    // Accepted: the node's answer is authoritative.
    return sent === hash ? { hash, outcome: 'accepted', attempts: attempt } : { hash: sent, outcome: 'accepted', attempts: attempt, localHash: hash };
  }
  return { hash, outcome: 'ambiguous', attempts, lastError };
}
