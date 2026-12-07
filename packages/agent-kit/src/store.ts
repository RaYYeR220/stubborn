/**
 * What a fan's agent keeps: its Verified Fan credential and its tickets, each with the private key that holds it.
 * Everything here is the agent's own; the box office never sees a holder secret.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { IssuedCredential } from '@stubborn/core';

export interface HeldKey {
  secret: string;
  public: string;
}

export interface HeldTicket {
  eventId: string;
  seat: { section: string; row: string; seat: string };
  key: HeldKey;
  credential: IssuedCredential;
  orderId: string;
  status: 'active' | 'listed' | 'sold' | 'returned';
  paymentTx?: string;
  listingId?: string;
  boughtAt: string;
}

export interface AgentState {
  fan?: { fanId: string; adult: boolean; homeFan: boolean; key: HeldKey; credential: IssuedCredential; enrolledAt: string; receipt: string; revokedAt?: string; revokeTx?: string };
  tickets: HeldTicket[];
  /** Keys generated for a quote that has not been paid yet. */
  pending: Record<string, HeldKey[]>;
}

export interface AgentStore {
  load(): AgentState;
  save(state: AgentState): void;
}

export class MemoryStore implements AgentStore {
  private state: AgentState = { tickets: [], pending: {} };
  load() {
    return structuredClone(this.state);
  }
  save(state: AgentState) {
    this.state = structuredClone(state);
  }
}

/** One JSON file per agent, written atomically. */
export class FileStore implements AgentStore {
  constructor(private readonly path: string) {}
  load(): AgentState {
    try {
      return JSON.parse(readFileSync(this.path, 'utf8')) as AgentState;
    } catch {
      return { tickets: [], pending: {} };
    }
  }
  save(state: AgentState) {
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
    renameSync(tmp, this.path);
  }
}
