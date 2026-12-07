/**
 * The record. Every sale, resale, gate entry and refusal becomes a receipt: canonical JSON, chained to the one
 * before it, signed by the box office and countersigned by the agent it concerns. Receipts are batched into a
 * Merkle tree whose root is written to the chain, so anyone holding a receipt can prove it was recorded at that
 * time and has not changed since. Receipts carry account addresses and agent ids, never personal data: the way
 * from an agent back to a person runs through the owner account and Concordium's identity disclosure process.
 */
import { createHash, createPrivateKey, createPublicKey, sign as edSign, verify as edVerify } from 'node:crypto';

export type ReceiptKind = 'enrollment' | 'sale' | 'resale' | 'entry' | 'refusal' | 'revocation';

export interface ReceiptBody {
  kind: ReceiptKind;
  eventId: string;
  seat?: { section: string; row: string; seat: string };
  agent: { tokenId: string | null; owner: string | null; key: string | null };
  /** For resales: the agent that sold. */
  counterparty?: { tokenId: string | null; owner: string | null };
  payment?: { tx: string; payer: string; payTo: string; amount: string; asset: string };
  credential?: { registry: string; holder: string; tx?: string };
  checks: { code: string; ok: boolean; detail: string }[];
  /** What the box office asked the agent to prove, what the presentation proved, and what it revealed. */
  proof?: {
    challenge: string;
    asked: { reveal: string[]; adult: boolean; homeFan: boolean };
    credential?: { id: string; registry: string; status: string };
    proven: { type: string; attribute: string; detail?: string }[];
    revealed: Record<string, string>;
    notRevealed: string[];
  };
  at: string;
}

export interface Receipt extends ReceiptBody {
  seq: number;
  prev: string;
  hash: string;
  boxOfficeSig: string;
  agentSig?: string;
}

/** Deterministic JSON: sorted keys, bigint as decimal string, no whitespace. */
export function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return typeof value === 'bigint' ? JSON.stringify(value.toString()) : JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
}

export const sha256hex = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');

export const GENESIS = '0'.repeat(64);

export function receiptHash(body: ReceiptBody, seq: number, prev: string): string {
  return sha256hex(`stubborn-receipt:v1|${seq}|${prev}|${canonical(body)}`);
}

// ---- ed25519 with raw 32-byte keys (hex) ----
const PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

export function signHex(secretHex: string, messageHex: string): string {
  const key = createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, Buffer.from(secretHex, 'hex')]), format: 'der', type: 'pkcs8' });
  return edSign(null, Buffer.from(messageHex, 'hex'), key).toString('hex');
}

export function verifyHex(publicHex: string, messageHex: string, signatureHex: string): boolean {
  try {
    const key = createPublicKey({ key: Buffer.concat([SPKI_PREFIX, Buffer.from(publicHex, 'hex')]), format: 'der', type: 'spki' });
    return edVerify(null, Buffer.from(messageHex, 'hex'), key, Buffer.from(signatureHex, 'hex'));
  } catch {
    return false;
  }
}

export function publicKeyOf(secretHex: string): string {
  const key = createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, Buffer.from(secretHex, 'hex')]), format: 'der', type: 'pkcs8' });
  const spki = createPublicKey(key).export({ format: 'der', type: 'spki' });
  return Buffer.from(spki).subarray(SPKI_PREFIX.length).toString('hex');
}

export function makeReceipt(body: ReceiptBody, seq: number, prev: string, boxOfficeSecret: string): Receipt {
  const hash = receiptHash(body, seq, prev);
  return { ...body, seq, prev, hash, boxOfficeSig: signHex(boxOfficeSecret, hash) };
}

export interface ReceiptCheck {
  hashOk: boolean;
  chainOk: boolean;
  boxOfficeSigOk: boolean;
  agentSigOk: boolean | null;
}

export function checkReceipt(r: Receipt, boxOfficeKey: string, prevHash?: string): ReceiptCheck {
  const { seq, prev, hash, boxOfficeSig, agentSig, ...body } = r;
  const hashOk = receiptHash(body, seq, prev) === hash;
  return {
    hashOk,
    chainOk: prevHash === undefined ? true : prev === prevHash,
    boxOfficeSigOk: verifyHex(boxOfficeKey, hash, boxOfficeSig),
    agentSigOk: agentSig && body.agent.key ? verifyHex(body.agent.key, hash, agentSig) : null,
  };
}

// ---- Merkle batches ----
const leaf = (h: string) => sha256hex(Buffer.concat([Buffer.from([0]), Buffer.from(h, 'hex')]));
const node = (l: string, r: string) => sha256hex(Buffer.concat([Buffer.from([1]), Buffer.from(l, 'hex'), Buffer.from(r, 'hex')]));

export function merkleRoot(hashes: string[]): string {
  if (hashes.length === 0) throw new Error('empty batch');
  let level = hashes.map(leaf);
  while (level.length > 1) {
    const next: string[] = [];
    for (let i = 0; i < level.length; i += 2) next.push(i + 1 < level.length ? node(level[i], level[i + 1]) : level[i]);
    level = next;
  }
  return level[0];
}

export type ProofStep = { side: 'L' | 'R'; hash: string };

export function merkleProof(hashes: string[], index: number): ProofStep[] {
  if (index < 0 || index >= hashes.length) throw new Error('index out of range');
  const proof: ProofStep[] = [];
  let level = hashes.map(leaf);
  let i = index;
  while (level.length > 1) {
    const sibling = i % 2 === 0 ? i + 1 : i - 1;
    if (sibling < level.length) proof.push({ side: i % 2 === 0 ? 'R' : 'L', hash: level[sibling] });
    const next: string[] = [];
    for (let j = 0; j < level.length; j += 2) next.push(j + 1 < level.length ? node(level[j], level[j + 1]) : level[j]);
    level = next;
    i = Math.floor(i / 2);
  }
  return proof;
}

export function verifyMerkleProof(hash: string, proof: ProofStep[], root: string): boolean {
  let acc = leaf(hash);
  for (const step of proof) acc = step.side === 'R' ? node(acc, step.hash) : node(step.hash, acc);
  return acc === root;
}

/**
 * What goes on chain for a batch (a RegisterData transaction holds at most 256 bytes):
 * `stubborn:v1:<root>:<first seq>-<last seq>:<last receipt hash prefix>`.
 */
export function anchorPayload(root: string, firstSeq: number, lastSeq: number, lastHash: string): string {
  const s = `stubborn:v1:${root}:${firstSeq}-${lastSeq}:${lastHash.slice(0, 16)}`;
  if (Buffer.byteLength(s) > 256) throw new Error('anchor payload too long');
  return s;
}

export function parseAnchor(payload: string): { root: string; first: number; last: number; lastHashPrefix: string } | null {
  const m = /^stubborn:v1:([0-9a-f]{64}):(\d+)-(\d+):([0-9a-f]{16})$/.exec(payload);
  return m ? { root: m[1], first: Number(m[2]), last: Number(m[3]), lastHashPrefix: m[4] } : null;
}
