/**
 * The box office's HTTP contract, shared by the box office, fan agents and the web app.
 *
 * Agents sign every request with their agent key (the ed25519 key bound to their owner through CIS-8 and holding
 * their credentials). The box office checks the signature and then checks on chain that the key really is that
 * agent's bound key, so a request cannot borrow another agent's identity.
 */
import { sha256hex, signHex, verifyHex } from './receipts.ts';
import type { Check } from './rules.ts';
import type { Zone } from './venue.ts';

export const AGENT_HEADERS = {
  id: 'x-agent-id',
  key: 'x-agent-key',
  time: 'x-agent-time',
  sig: 'x-agent-signature',
} as const;

export const MAX_CLOCK_SKEW_MS = 60_000;

export function requestDigest(method: string, path: string, body: string, time: string, agentId: string): string {
  return sha256hex(`stubborn-request:v1|${method.toUpperCase()}|${path}|${agentId}|${time}|${sha256hex(body)}`);
}

export function signRequest(opts: { method: string; path: string; body: string; agentId: string; key: { secret: string; public: string }; now?: Date }): Record<string, string> {
  const time = (opts.now ?? new Date()).toISOString();
  const digest = requestDigest(opts.method, opts.path, opts.body, time, opts.agentId);
  return {
    [AGENT_HEADERS.id]: opts.agentId,
    [AGENT_HEADERS.key]: opts.key.public,
    [AGENT_HEADERS.time]: time,
    [AGENT_HEADERS.sig]: signHex(opts.key.secret, digest),
  };
}

export type SignatureCheck = { ok: true; agentId: string; key: string } | { ok: false; reason: string };

export function checkRequestSignature(opts: { method: string; path: string; body: string; headers: (name: string) => string | undefined; now?: Date }): SignatureCheck {
  const agentId = opts.headers(AGENT_HEADERS.id);
  const key = opts.headers(AGENT_HEADERS.key);
  const time = opts.headers(AGENT_HEADERS.time);
  const sig = opts.headers(AGENT_HEADERS.sig);
  if (!agentId || !key || !time || !sig) return { ok: false, reason: 'request is not signed by an agent' };
  if (!/^\d+$/.test(agentId) || !/^[0-9a-f]{64}$/i.test(key)) return { ok: false, reason: 'malformed agent headers' };
  const skew = Math.abs((opts.now ?? new Date()).getTime() - new Date(time).getTime());
  if (!Number.isFinite(skew) || skew > MAX_CLOCK_SKEW_MS) return { ok: false, reason: 'request timestamp outside the allowed window' };
  const digest = requestDigest(opts.method, opts.path, opts.body, time, agentId);
  if (!verifyHex(key, digest, sig)) return { ok: false, reason: 'agent signature does not verify' };
  return { ok: true, agentId, key: key.toLowerCase() };
}

// ---------------------------------------------------------------- payloads

export interface SectionView {
  id: string;
  name: string;
  zone: Zone;
  tier: string;
  faceValue: string;
  rows: number;
  seatsPerRow: number;
  arc: [number, number];
  free: number;
  held: number;
  sold: number;
}

export interface EventView {
  id: string;
  title: string;
  home: string;
  away: string;
  venue: string;
  startsAt: string;
  presaleUntil: string;
  asset: { id: string; decimals: number; symbol: string };
  perFanCap: number;
  sections: SectionView[];
}

export interface EnrollChallenge {
  challengeId: string;
  /** 32-byte hex challenge the owner's presentation must answer. */
  challenge: string;
  /** What the owner is asked to prove; any subset may be proven, each one sets one credential attribute. */
  asks: { adult: { minAge: number }; homeFan: { countries: string[] } };
  expiresAt: string;
}

/** A credential as the issuer hands it to the holder (JSON form; integers travel as `{ $u64 }`). No secrets. */
export interface IssuedCredential {
  kind: 'verifiedFan' | 'ticket';
  credentialType: string;
  registry: { index: string; subindex: string };
  holderId: string;
  values: Record<string, unknown>;
  randomness: Record<string, string>;
  signature: string;
  issuerPublicKey: string;
  validFrom: string;
  validUntil?: string;
  txHash: string;
}

export interface EnrollResult {
  fanId: string;
  adult: boolean;
  homeFan: boolean;
  credential: IssuedCredential;
  receipt: string;
}

export interface Quote {
  id: string;
  kind: 'sale' | 'resale';
  eventId: string;
  section: string;
  seats: { row: string; seat: string }[];
  amount: string;
  asset: string;
  payTo: string;
  expiresAt: string;
  /** Where to pay: a POST here answers 402 with the x402 requirements. */
  checkout: string;
}

export interface IssuedTicket {
  seat: { section: string; row: string; seat: string };
  credential: IssuedCredential;
}

export interface CheckoutResult {
  orderId: string;
  payment: { tx: string; payer: string; payTo: string; amount: string; asset: string };
  tickets: IssuedTicket[];
  checks: Check[];
  receipt: string;
}

export interface Refusal {
  error: 'refused';
  refusal: Check;
  checks: Check[];
  receipt?: string;
}
