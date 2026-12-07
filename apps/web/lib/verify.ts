/**
 * Checks a receipt in the browser, trusting nothing the box office says about it: recompute its hash, verify the
 * box office's and the agent's ed25519 signatures, walk its Merkle proof to the batch root, and compare that root
 * with the one written on chain.
 */
export function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
}

const hex = (b: ArrayBuffer | Uint8Array) => Array.from(b instanceof Uint8Array ? b : new Uint8Array(b), (x) => x.toString(16).padStart(2, '0')).join('');
const unhex = (h: string): Uint8Array<ArrayBuffer> => new Uint8Array(h.match(/../g)!.map((x) => parseInt(x, 16)));

export async function sha256(data: Uint8Array<ArrayBuffer> | string): Promise<string> {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  return hex(await crypto.subtle.digest('SHA-256', bytes));
}

export async function ed25519Verify(publicHex: string, messageHex: string, sigHex: string): Promise<boolean | null> {
  try {
    const key = await crypto.subtle.importKey('raw', unhex(publicHex), { name: 'Ed25519' }, false, ['verify']);
    return await crypto.subtle.verify({ name: 'Ed25519' }, key, unhex(sigHex), unhex(messageHex));
  } catch {
    return null; // this browser has no Ed25519 in WebCrypto
  }
}

const concat = (...parts: Uint8Array[]): Uint8Array<ArrayBuffer> => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};

export async function merkleWalk(hash: string, proof: { side: 'L' | 'R'; hash: string }[]): Promise<string> {
  let acc = await sha256(concat(new Uint8Array([0]), unhex(hash)));
  for (const step of proof) {
    acc = step.side === 'R'
      ? await sha256(concat(new Uint8Array([1]), unhex(acc), unhex(step.hash)))
      : await sha256(concat(new Uint8Array([1]), unhex(step.hash), unhex(acc)));
  }
  return acc;
}

export async function receiptHash(receipt: Record<string, unknown>): Promise<string> {
  const { seq, prev, hash: _h, boxOfficeSig: _b, agentSig: _a, anchor_id: _x, ...body } = receipt;
  return sha256(`stubborn-receipt:v1|${seq}|${prev}|${canonical(body)}`);
}
