import { AccountAddress } from '@concordium/web-sdk';
import { GENESIS_HASH_HEX, REGISTRY, type ContractRef } from './constants.ts';

const u64le = (v: bigint | number) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(v));
  return b;
};
const lenPrefixed = (bytes: Uint8Array | string) => {
  const body = typeof bytes === 'string' ? Buffer.from(bytes, 'utf8') : Buffer.from(bytes);
  const len = Buffer.alloc(4);
  len.writeUInt32LE(body.length);
  return Buffer.concat([len, body]);
};
const accountBytes = (address: string) => Buffer.from(AccountAddress.fromBase58(address).decodedAddress);
const contractBytes = (c: ContractRef) => Buffer.concat([u64le(c.index), u64le(c.subindex)]);

export type ExternalKey = { namespace: string; keyType: string; publicKeyHex: string };

/**
 * Bytes the external key signs to prove control in CIS-8 `registerExternalKey`:
 *   "CIS-8/v1/canonical" ‖ account(32) ‖ contract(index u64 LE ‖ subindex u64 LE) ‖ genesis(32)
 *   ‖ len‖external_namespace ‖ len‖key_namespace ‖ len‖key_type ‖ len‖public_key ‖ len‖proof_scheme
 * (len = u32 LE). The account is inside the signed bytes, so a proof cannot be replayed for another account.
 */
export function cis8CanonicalBytes(opts: {
  account: string;
  key: ExternalKey;
  proofScheme: string;
  externalNamespace?: string;
  contract?: ContractRef;
  genesisHashHex?: string;
}): Uint8Array {
  return new Uint8Array(
    Buffer.concat([
      Buffer.from('CIS-8/v1/canonical', 'utf8'),
      accountBytes(opts.account),
      contractBytes(opts.contract ?? REGISTRY.cis8),
      Buffer.from(opts.genesisHashHex ?? GENESIS_HASH_HEX, 'hex'),
      lenPrefixed(opts.externalNamespace ?? opts.key.namespace),
      lenPrefixed(opts.key.namespace),
      lenPrefixed(opts.key.keyType),
      lenPrefixed(Buffer.from(opts.key.publicKeyHex, 'hex')),
      lenPrefixed(opts.proofScheme),
    ])
  );
}

/**
 * The 162-byte message the new payment wallet signs for CIS-8004 `setAgentWallet`:
 *   "CIS-8004/v1/setAgentWallet" ‖ token_id u64 LE ‖ owner(32) ‖ new_wallet(32) ‖ nonce u64 LE
 *   ‖ deadline_ms u64 LE ‖ contract(16) ‖ genesis(32)
 * The nonce is the agent's live wallet nonce, so a signature is single-use.
 */
export function agentWalletCanonicalBytes(opts: {
  tokenId: bigint;
  owner: string;
  newWallet: string;
  nonce: bigint;
  deadlineMs: bigint | number;
  contract?: ContractRef;
  genesisHashHex?: string;
}): Uint8Array {
  const out = Buffer.concat([
    Buffer.from('CIS-8004/v1/setAgentWallet', 'utf8'),
    u64le(opts.tokenId),
    accountBytes(opts.owner),
    accountBytes(opts.newWallet),
    u64le(opts.nonce),
    u64le(opts.deadlineMs),
    contractBytes(opts.contract ?? REGISTRY.cis8004),
    Buffer.from(opts.genesisHashHex ?? GENESIS_HASH_HEX, 'hex'),
  ]);
  if (out.length !== 162) throw new Error(`setAgentWallet message must be 162 bytes, got ${out.length}`);
  return new Uint8Array(out);
}

/**
 * Wire form of a single-key `AccountSignatures` map: {credential 0: {key 0: Ed25519(sig)}}
 * = 0x01 ‖ 0x00 ‖ 0x01 ‖ 0x00 ‖ 0x00 ‖ sig(64).
 */
export function singleKeyAccountSignatures(signature: Uint8Array): Uint8Array {
  if (signature.length !== 64) throw new Error('ed25519 signature must be 64 bytes');
  return new Uint8Array(Buffer.concat([Buffer.from([1, 0, 1, 0, 0]), Buffer.from(signature)]));
}
