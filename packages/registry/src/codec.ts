import { createHash } from 'node:crypto';
import { ContractAddress, tokenAddressFromBase58, tokenAddressToBase58 } from '@concordium/web-sdk';
import { CHAIN_ID, REGISTRY, type ContractRef } from './constants.ts';

const U64_MAX = (1n << 64n) - 1n;

/** CIS-8004 token ids are u64, encoded as an 8-byte little-endian CIS-2 token id. */
export function tokenIdToHex(tokenId: bigint | number | string): string {
  const id = BigInt(tokenId);
  if (id < 0n || id > U64_MAX) throw new RangeError(`token id out of u64 range: ${tokenId}`);
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64LE(id);
  return buf.toString('hex');
}

export function tokenIdFromHex(hex: string): bigint {
  const buf = Buffer.from(hex, 'hex');
  if (buf.length !== 8) throw new Error(`expected an 8-byte CIS-8004 token id, got ${buf.length} bytes`);
  return buf.readBigUInt64LE();
}

/**
 * Token id as it appears in the registry's CIS-2 Mint/Transfer events. The deployed CIS-8004 contract
 * logs the u64 token id with an extra length byte (0x08 ‖ 8 bytes), so a generic CIS-2 decoder reads
 * a 9-byte id. Both forms are accepted.
 */
export function tokenIdFromEventHex(hexId: string): bigint {
  const buf = Buffer.from(hexId, 'hex');
  if (buf.length === 9 && buf[0] === 8) return buf.readBigUInt64LE(1);
  return tokenIdFromHex(hexId);
}

/** Short badge form: Base58Check CIS-2 token address of the agent NFT. */
export function badgeOf(tokenId: bigint | number | string, registry: ContractRef = REGISTRY.cis8004): string {
  return tokenAddressToBase58({
    contract: ContractAddress.create(registry.index, registry.subindex),
    id: tokenIdToHex(tokenId),
  });
}

export type ParsedBadge = { badge: string; tokenId: bigint; registry: ContractRef };

/**
 * Accepts a token id (number/bigint/decimal string), a short badge (Base58Check token address)
 * or a canonical CAIP-19 badge (`ccd:<chain>/cis-2:<badge>`).
 */
export function parseBadge(input: bigint | number | string): ParsedBadge {
  if (typeof input !== 'string' || /^\d+$/.test(input)) {
    const tokenId = BigInt(input);
    return { badge: badgeOf(tokenId), tokenId, registry: REGISTRY.cis8004 };
  }
  let short = input.trim();
  const caip19 = short.match(/^(ccd:[0-9a-f]{32})\/cis-2:([1-9A-HJ-NP-Za-km-z]+)$/);
  if (caip19) {
    if (caip19[1] !== CHAIN_ID) throw new Error(`badge belongs to chain ${caip19[1]}, expected ${CHAIN_ID}`);
    short = caip19[2];
  }
  const addr = tokenAddressFromBase58(short);
  return {
    badge: short,
    tokenId: tokenIdFromHex(addr.id),
    registry: { index: addr.contract.index, subindex: addr.contract.subindex },
  };
}

export const caip10Account = (address: string) => `${CHAIN_ID}:${address}`;
export const caip10Contract = (c: ContractRef) => `${CHAIN_ID}:${c.index}.${c.subindex}`;
export const caip19Badge = (badge: string) => `${CHAIN_ID}/cis-2:${badge}`;

export const sha256Hex = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');

/** Schema-decoded byte arrays come back as arrays of bigint/number; normalise them. */
export function bytesFromDecoded(value: ReadonlyArray<bigint | number>): Uint8Array {
  return Uint8Array.from(value, (b) => Number(b));
}

export const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');

/** Schema-encoded `Option<T>` values decode to `{ Some: [T] }` or `{ None: [] }`. */
export function optionOf<T>(value: { Some?: [T]; None?: [] } | undefined): T | undefined {
  return value && 'Some' in value && value.Some ? value.Some[0] : undefined;
}

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

/** Plain Base58 (no checksum), as used for Solana addresses. */
export function base58Encode(bytes: Uint8Array): string {
  let n = BigInt('0x' + (hex(bytes) || '0'));
  let out = '';
  while (n > 0n) {
    out = B58[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    out = '1' + out;
  }
  return out;
}

export function base58Decode(str: string): Uint8Array {
  let n = 0n;
  for (const ch of str) {
    const v = B58.indexOf(ch);
    if (v < 0) throw new Error(`invalid base58 character '${ch}'`);
    n = n * 58n + BigInt(v);
  }
  let h = n === 0n ? '' : n.toString(16);
  if (h.length % 2) h = '0' + h;
  const lead = str.match(/^1*/)![0].length;
  return Uint8Array.from([...new Uint8Array(lead), ...Buffer.from(h, 'hex')]);
}

/** JSON replacer that keeps bigints readable. */
export const bigintReplacer = (_k: string, v: unknown) => (typeof v === 'bigint' ? v.toString() : v);
