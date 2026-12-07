import { TESTNET } from '@stubborn/chain';

/** Full genesis block hash of Concordium testnet; the CAIP-2 chain id is its first 32 hex chars. */
export const GENESIS_HASH_HEX = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';

/** CAIP-2 chain id, e.g. `ccd:4221332d34e1694168c2a0c0b3fd0f27`. */
export const CHAIN_ID = TESTNET.caip2;

export type ContractRef = { index: bigint; subindex: bigint };

export const REGISTRY = {
  cis8004: { ...TESTNET.registry.cis8004, name: 'CIS-8004' },
  cis8: { ...TESTNET.registry.cis8, name: 'CIS-8' },
} as const;

/**
 * Module references of the registry code we have reviewed and built against.
 * A verifier refuses to deal with an agent whose registry runs different code until it is reviewed.
 */
export const TRUSTED_MODULE_REFS = {
  cis8004: ['0e57473715d1c2a364fa626b8783688db32b7fac9d0e2fc97043da91e1a7d3eb'],
  cis8: ['3236c12fade1b559935906df2e0e43a372234eac5d40599d6e6cb12cdd6b9afd'],
} as const;

/** Registries (CIS-8004 instances) we accept badges from. */
export const TRUSTED_REGISTRIES: readonly ContractRef[] = [REGISTRY.cis8004];

export const BADGE_EXTENSION_URI = 'https://docs.concordium.com/a2a-extensions/concordium-badge/v1';
export const BADGE_DOCS_URL = 'https://docs.concordium.com/en/mainnet/technical-reference/agent-registry/concordium-badge.html';
export const ERC8004_REGISTRATION_TYPE = 'https://eips.ethereum.org/EIPS/eip-8004#registration-v1';

export const REGISTRY_SERVICE = {
  name: 'Concordium Agent Registry',
  mcp: 'https://agent-registry-mcp.concordium.com/mcp',
  rest: 'https://agent-registry-mcp.concordium.com/v1',
  sponsor: 'https://registry-sponsor-service.concordium.com/sponsor',
} as const;

/**
 * Each agent's key K is an ed25519 key bound in CIS-8 under the Solana proof scheme, so the same key
 * is also a valid Solana address. Namespace is the CAIP-2 id of Solana devnet, matching our testnet setup.
 */
export const AGENT_KEY_BINDING = {
  namespace: 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1',
  keyType: 'ed25519',
  proofScheme: 'solana-ed25519',
} as const;

export type IdpKind = 'personal' | 'business' | 'mixed';

/** Identity providers on Concordium testnet, keyed by `ipIdentity`. */
export const IDENTITY_PROVIDERS: Record<number, { name: string; kind: IdpKind }> = {
  0: { name: 'Test IDP (Personal)', kind: 'personal' },
  2: { name: 'Test IDP (Business)', kind: 'business' },
  3: { name: 'Digital Trust Solutions', kind: 'personal' },
  4: { name: 'Global FinReg', kind: 'mixed' },
  5: { name: 'Dataspike', kind: 'personal' },
};

/** Reserved CIS-8004 metadata key for the payment wallet; only writable through setAgentWallet. */
export const AGENT_WALLET_KEY = 'agentWallet';
