// Server-side record of issued credential-proof challenges. Each nonce can be
// redeemed once, before its expiry. Records are kept a while after expiry so a
// late or replayed attempt gets a precise reason instead of "unknown".

export interface ChallengeRecord {
  nonce: string;
  challenge: string;
  /** Unix seconds. */
  expiresAt: number;
}

export type TakeResult =
  | { ok: true; record: ChallengeRecord }
  | { ok: false; reason: 'credential_challenge_unknown' | 'credential_challenge_replayed' | 'credential_challenge_expired' };

/**
 * Storage for issued challenges. `take` must be atomic: of two concurrent
 * calls with the same nonce, at most one may succeed. The in-memory store
 * covers a single process; a multi-instance deployment needs a shared store
 * with the same semantics (e.g. a Redis SET NX + GETDEL).
 */
export interface ChallengeStore {
  put(record: ChallengeRecord): void | Promise<void>;
  take(nonce: string, nowSeconds: number): TakeResult | Promise<TakeResult>;
}

interface Entry {
  record: ChallengeRecord;
  used: boolean;
}

export class MemoryChallengeStore implements ChallengeStore {
  private readonly entries = new Map<string, Entry>();
  private readonly retentionSeconds: number;
  private readonly maxEntries: number;
  private readonly clock: () => number;

  constructor(options: { retentionSeconds?: number; maxEntries?: number; now?: () => number } = {}) {
    this.retentionSeconds = options.retentionSeconds ?? 600;
    this.maxEntries = options.maxEntries ?? 50_000;
    this.clock = options.now ?? (() => Math.floor(Date.now() / 1000));
  }

  get size(): number {
    return this.entries.size;
  }

  put(record: ChallengeRecord): void {
    this.sweep(this.clock());
    if (this.entries.has(record.nonce)) throw new Error('challenge nonce collision');
    this.entries.set(record.nonce, { record, used: false });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  take(nonce: string, nowSeconds: number): TakeResult {
    const entry = this.entries.get(nonce);
    if (!entry) return { ok: false, reason: 'credential_challenge_unknown' };
    if (entry.used) return { ok: false, reason: 'credential_challenge_replayed' };
    if (nowSeconds >= entry.record.expiresAt) return { ok: false, reason: 'credential_challenge_expired' };
    entry.used = true;
    return { ok: true, record: entry.record };
  }

  /** Drops records past expiry + retention. Insertion order approximates expiry order. */
  private sweep(nowSeconds: number): void {
    for (const [nonce, entry] of this.entries) {
      if (entry.record.expiresAt + this.retentionSeconds > nowSeconds) break;
      this.entries.delete(nonce);
    }
  }
}
