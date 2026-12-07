// Pure checks the paying agent runs before it signs anything.

import type { Network, PaymentRequired, PaymentRequirements } from '@x402/core/types';

export interface AssetAmount {
  /** "CCD" or a PLT token id. */
  asset: string;
  /** Atomic units (microCCD for CCD), decimal string. */
  amount: string;
}

const AMOUNT_RE = /^\d+$/;

export type MaxAmountCheck = { ok: true } | { ok: false; reason: 'invalid_amount' | 'asset_mismatch' | 'amount_exceeds_max' };

/** Refuses anything that is not the same asset at or below the cap. Malformed amounts are refused. */
export function checkMaxAmount(requested: AssetAmount, max: AssetAmount): MaxAmountCheck {
  if (typeof requested.amount !== 'string' || !AMOUNT_RE.test(requested.amount)) return { ok: false, reason: 'invalid_amount' };
  if (typeof max.amount !== 'string' || !AMOUNT_RE.test(max.amount)) return { ok: false, reason: 'invalid_amount' };
  if (typeof requested.asset !== 'string' || requested.asset.toUpperCase() !== max.asset.toUpperCase()) {
    return { ok: false, reason: 'asset_mismatch' };
  }
  return BigInt(requested.amount) <= BigInt(max.amount) ? { ok: true } : { ok: false, reason: 'amount_exceeds_max' };
}

/** Payment flows this client knows how to pay (x402 v2 §6.1); unknown flows are skipped. */
const KNOWN_FLOWS = new Set([undefined, 'authorization', 'upfront']);

/**
 * Picks the Concordium `exact` entry for our network and asset. Entries for
 * other networks, assets or unknown payment flows are ignored.
 */
export function selectRequirement(paymentRequired: PaymentRequired, want: { network: Network; asset: string }): PaymentRequirements | undefined {
  if (!Array.isArray(paymentRequired.accepts)) return undefined;
  return paymentRequired.accepts.find(
    (r) =>
      r?.scheme === 'exact' &&
      r.network === want.network &&
      typeof r.asset === 'string' &&
      r.asset.toUpperCase() === want.asset.toUpperCase() &&
      typeof r.payTo === 'string' &&
      typeof r.extra?.feePayer === 'string' &&
      KNOWN_FLOWS.has(r.extra?.paymentFlow as string | undefined),
  );
}
