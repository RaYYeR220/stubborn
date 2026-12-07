// The Stubborn agents and where their state lives. Secrets (agent key K, wallet keys) stay under
// secrets/agents/<slug>.json; the public summary is served at /agents/index.json.

import path from 'node:path';
import { buildBasicAccountSigner } from '@concordium/web-sdk';
import { SECRETS_DIR, readJson } from './accounts.ts';
import type { AgentRole } from './card.ts';
import type { Sender } from './contract.ts';
import type { AgentKey } from './keys.ts';

export type AgentSpec = { slug: string; persona: string; role: AgentRole };

export const AGENTS: readonly AgentSpec[] = [
  { slug: 'boxoffice-agent', persona: 'boxoffice', role: 'box-office' },
  { slug: 'mikkel-agent', persona: 'fan-mikkel', role: 'fan' },
  { slug: 'sofie-agent', persona: 'fan-sofie', role: 'fan' },
  { slug: 'teen-agent', persona: 'fan-teen', role: 'fan' },
];

export type AgentSecrets = {
  slug: string;
  role: AgentRole;
  persona: string;
  owner: string;
  /** Agent key K: CIS-8 bound key, Web3 ID holder key and HTTP request-signing key. */
  key: AgentKey;
  /** Separate payment account, opened from the owner's identity at `credNumber`. */
  wallet?: {
    address: string;
    credId: string;
    credNumber: number;
    signKey: string;
    verifyKey: string;
    deployTx: string;
    fundingTx?: string;
  };
  tokenId?: string;
  badge?: string;
  card?: { url: string; sha256: string };
  /** Transaction hashes by step, for the explorer. */
  txs: Record<string, string>;
  /** A register transaction submitted but not yet confirmed (crash recovery). */
  pendingRegisterTx?: string;
  updatedAt: string;
};

export type PublicAgentEntry = {
  slug: string;
  role: AgentRole;
  name: string;
  tokenId: string;
  badge: string;
  tokenAddress: string;
  owner: string;
  ownerIdentityProvider: string;
  wallet: string;
  agentKey: { publicKey: string; solanaAddress: string; did: string; cis8Namespace: string };
  card: { url: string; sha256: string };
  explorer: { owner: string; wallet: string; registry: string };
};

export type PublicAgentIndex = {
  network: 'testnet';
  chain: string;
  registries: { cis8004: string; cis8: string };
  updatedAt: string;
  agents: PublicAgentEntry[];
};

export const agentSecretsPath = (slug: string) => path.join(SECRETS_DIR, 'agents', `${slug}.json`);

export function loadAgentSecrets(slug: string): AgentSecrets {
  const s = readJson<AgentSecrets>(agentSecretsPath(slug));
  if (!s) throw new Error(`no onboarding state for ${slug}; run packages/registry/scripts/onboard.ts`);
  return s;
}

/** Sender for the agent's payment wallet (the account that pays or is paid over x402). */
export function walletSender(s: AgentSecrets): Sender {
  if (!s.wallet) throw new Error(`${s.slug} has no payment wallet yet`);
  return { address: s.wallet.address, signer: buildBasicAccountSigner(s.wallet.signKey) };
}
