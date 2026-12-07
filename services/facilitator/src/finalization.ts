// Finalization tracking for sponsored payments.
//
// Right after submission a Concordium node can answer `getBlockItemStatus`
// with gRPC NOT_FOUND because it has not indexed the transaction yet. The SDK's
// `waitForTransactionFinalization` rejects on that first NOT_FOUND, so the
// stock facilitator signer reports `finalization_failed: transaction not found`
// for payments that finalize a few seconds later (x402 issue #4492).
//
// This module polls the status by hash instead, with capped exponential backoff,
// treating NOT_FOUND and transient transport errors as "not visible yet" until
// the deadline. It never opens a block stream, so nothing is left running when
// it returns.

import { AccountAddress, BlockHash, CcdAmount, TransactionHash, isRpcError } from '@concordium/web-sdk';
import type { BlockItemStatus } from '@concordium/web-sdk';

export interface StatusSource {
  getBlockItemStatus(hash: TransactionHash.Type): Promise<BlockItemStatus>;
}

export interface PollOptions {
  timeoutMs: number;
  /** First wait between polls. */
  initialDelayMs?: number;
  /** Upper bound for the wait between polls. */
  maxDelayMs?: number;
  /** Multiplier applied to the wait after each poll. */
  backoff?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  onRetry?: (info: { attempt: number; reason: string; delayMs: number }) => void;
}

export type PollResult =
  | { kind: 'finalized'; status: Extract<BlockItemStatus, { status: 'finalized' }>; attempts: number }
  | { kind: 'deadline'; status?: BlockItemStatus; attempts: number; lastError?: string };

/** gRPC codes that mean "ask again later" rather than "this will never work". */
const RETRYABLE_CODES = new Set(['NOT_FOUND', 'UNAVAILABLE', 'DEADLINE_EXCEEDED', 'RESOURCE_EXHAUSTED', 'ABORTED']);

export function isRetryableStatusError(error: unknown): string | undefined {
  if (isRpcError(error) && RETRYABLE_CODES.has(error.code)) return error.code;
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && RETRYABLE_CODES.has(code)) return code;
  return undefined;
}

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Polls the node until the transaction is finalized or the deadline passes.
 * Returns the last status seen at the deadline instead of throwing, so the
 * caller can tell "never visible" apart from "committed but not final yet".
 * Non-retryable errors are rethrown immediately.
 */
export async function pollUntilFinalized(
  source: StatusSource,
  hash: TransactionHash.Type,
  options: PollOptions,
): Promise<PollResult> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? realSleep;
  const maxDelay = options.maxDelayMs ?? 2_000;
  const factor = options.backoff ?? 1.6;
  const deadline = now() + options.timeoutMs;

  let delay = options.initialDelayMs ?? 250;
  let attempts = 0;
  let latest: BlockItemStatus | undefined;
  let lastError: string | undefined;

  for (;;) {
    attempts += 1;
    let reason: string;
    try {
      const status = await source.getBlockItemStatus(hash);
      if (status.status === 'finalized') return { kind: 'finalized', status, attempts };
      latest = status;
      reason = status.status;
      lastError = undefined;
    } catch (error) {
      const code = isRetryableStatusError(error);
      if (!code) throw error;
      reason = code;
      lastError = code;
    }

    const remaining = deadline - now();
    if (remaining <= 0) return { kind: 'deadline', status: latest, attempts, lastError };

    const wait = Math.min(delay, remaining);
    options.onRetry?.({ attempt: attempts, reason, delayMs: wait });
    await sleep(wait);
    delay = Math.min(Math.round(delay * factor), maxDelay);
  }
}

/** On-chain facts about a finalized payment, in the shape the x402 scheme expects. */
export interface FinalizedPayment {
  txHash: string;
  status: 'finalized' | 'committed';
  sender: string;
  recipient?: string;
  amount?: string;
  asset?: string;
  blockHash?: string;
  /** Fee charged to the sender, in microCCD (zero when sponsored). */
  senderCost?: bigint;
  sponsor?: string;
  /** Fee charged to the sponsor, in microCCD. */
  sponsorCost?: bigint;
  /** Energy the transaction used. */
  energy?: bigint;
  memo?: string;
}

export class TransactionRejectedError extends Error {
  constructor(
    readonly txHash: string,
    readonly rejectReason: string,
  ) {
    super(`transaction_rejected_on_chain: ${rejectReason}`);
    this.name = 'TransactionRejectedError';
  }
}

/** The SDK reports the sender's cost as bigint microCCD and the sponsor's as a CcdAmount. */
const microCcd = (value: unknown): bigint | undefined => {
  if (typeof value === 'bigint') return value;
  if (CcdAmount.instanceOf(value)) return value.microCcdAmount;
  return undefined;
};

const addressOf = (value: unknown): string | undefined => {
  if (value == null) return undefined;
  if (AccountAddress.instanceOf(value)) return AccountAddress.toBase58(value);
  const nested = (value as { address?: unknown }).address;
  if (typeof nested === 'string') return nested;
  if (nested != null) return addressOf(nested);
  return undefined;
};

/**
 * Reads the payment facts from a finalized block item. Rejected transactions
 * raise `TransactionRejectedError`; unknown summary shapes yield a record
 * without a recipient, which the scheme then refuses (fail closed).
 */
export function readFinalizedPayment(txHash: string, finalized: Extract<BlockItemStatus, { status: 'finalized' }>): FinalizedPayment {
  const blockHash = BlockHash.toHexString(finalized.outcome.blockHash);
  const summary = finalized.outcome.summary as Record<string, any> | null;
  const base: FinalizedPayment = { txHash, status: 'finalized', sender: '', blockHash };
  if (!summary || summary.type !== 'accountTransaction') return base;

  base.sender = addressOf(summary.sender) ?? '';
  base.senderCost = microCcd(summary.cost);
  base.energy = typeof summary.energyCost?.value === 'bigint' ? summary.energyCost.value : undefined;
  if (summary.sponsor) {
    base.sponsor = addressOf(summary.sponsor.sponsor);
    base.sponsorCost = microCcd(summary.sponsor.cost);
  }

  switch (summary.transactionType) {
    case 'failed': {
      const reason = summary.rejectReason?.tag ?? 'unknown';
      throw new TransactionRejectedError(txHash, String(reason));
    }
    case 'transfer':
    case 'transferWithMemo': {
      const transfer = summary.transfer;
      if (!transfer) return base;
      return {
        ...base,
        recipient: addressOf(transfer.to),
        amount: CcdAmount.instanceOf(transfer.amount) ? transfer.amount.microCcdAmount.toString() : undefined,
        asset: 'CCD',
        memo: typeof summary.memo?.memo === 'string' ? summary.memo.memo : undefined,
      };
    }
    case 'tokenUpdate': {
      const events: any[] = Array.isArray(summary.events) ? summary.events : [];
      const transfer = events.find((e) => e?.tag === 'TokenTransfer');
      if (!transfer) return base;
      return {
        ...base,
        recipient: addressOf(transfer.to),
        amount: transfer.amount?.value?.toString(),
        asset: transfer.tokenId?.value ?? transfer.tokenId?.toString(),
      };
    }
    default:
      return base;
  }
}
