import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from 'node:crypto';
import { base58Encode } from './codec.ts';

// PKCS#8 / SPKI DER prefixes for raw 32-byte ed25519 keys (RFC 8410).
const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const SPKI_ED25519_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

/** Raw ed25519 private key (the 32-byte seed, hex) to a node KeyObject. */
export function ed25519PrivateKey(seedHex: string): KeyObject {
  const seed = Buffer.from(seedHex, 'hex');
  if (seed.length !== 32) throw new Error('ed25519 private key must be 32 bytes');
  return createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]), format: 'der', type: 'pkcs8' });
}

export function ed25519PublicKeyHex(seedHex: string): string {
  const spki = createPublicKey(ed25519PrivateKey(seedHex)).export({ format: 'der', type: 'spki' });
  return Buffer.from(spki.subarray(SPKI_ED25519_PREFIX.length)).toString('hex');
}

/** Plain ed25519 signature over `message` (no prefixing or pre-hashing). */
export function ed25519Sign(seedHex: string, message: Uint8Array): Uint8Array {
  return new Uint8Array(sign(null, message, ed25519PrivateKey(seedHex)));
}

export function ed25519Verify(publicKeyHex: string, message: Uint8Array, signature: Uint8Array): boolean {
  const pub = Buffer.from(publicKeyHex, 'hex');
  if (pub.length !== 32 || signature.length !== 64) return false;
  const key = createPublicKey({ key: Buffer.concat([SPKI_ED25519_PREFIX, pub]), format: 'der', type: 'spki' });
  return verify(null, message, key, signature);
}

/**
 * An agent's single ed25519 key K. The same key is:
 *  - bound to the owner account in CIS-8 (Solana proof scheme) and referenced from the CIS-8004 agent,
 *  - the holder key of the agent's Web3 ID credentials (`did:ccd:testnet:pkc:<publicKey>`),
 *  - the key the agent signs its HTTP requests with.
 */
export type AgentKey = {
  /** 32-byte ed25519 seed, hex. Secret. */
  secretKeyHex: string;
  publicKeyHex: string;
  /** The public key in Solana address form. */
  solanaAddress: string;
  /** Web3 ID holder DID on Concordium testnet. */
  did: string;
};

export function agentKeyFromSecret(secretKeyHex: string): AgentKey {
  const publicKeyHex = ed25519PublicKeyHex(secretKeyHex);
  return {
    secretKeyHex,
    publicKeyHex,
    solanaAddress: base58Encode(Buffer.from(publicKeyHex, 'hex')),
    did: `did:ccd:testnet:pkc:${publicKeyHex}`,
  };
}

export function generateAgentKey(): AgentKey {
  const { privateKey } = generateKeyPairSync('ed25519');
  const der = privateKey.export({ format: 'der', type: 'pkcs8' });
  return agentKeyFromSecret(Buffer.from(der.subarray(PKCS8_ED25519_PREFIX.length)).toString('hex'));
}

/** Public part of an agent key, safe to publish. */
export function publicAgentKey(k: AgentKey): Omit<AgentKey, 'secretKeyHex'> {
  const { secretKeyHex: _secret, ...pub } = k;
  return pub;
}
