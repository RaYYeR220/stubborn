// Agent Card = ERC-8004 registration file + A2A v1.0 Agent Card in one JSON document, with the
// Verified by Concordium badge as an A2A extension. The bytes are fully determined by the input
// (fixed key order, no timestamps), so the SHA-256 anchored on chain can be recomputed anywhere.

import { badgeOf, caip10Account, caip10Contract, caip19Badge, sha256Hex } from './codec.ts';
import {
  AGENT_KEY_BINDING,
  BADGE_DOCS_URL,
  BADGE_EXTENSION_URI,
  ERC8004_REGISTRATION_TYPE,
  REGISTRY,
  REGISTRY_SERVICE,
} from './constants.ts';

export type Skill = { id: string; name: string; description: string; tags: string[] };

export type AgentCardInput = {
  name: string;
  description: string;
  version: string;
  /** Public URL the card is served at (the on-chain agent_uri). */
  cardUrl: string;
  /** Owner account of the agent NFT. */
  owner: string;
  /** Payment wallet; omitted from the badge until it is bound on chain. */
  wallet?: string;
  /** CIS-8004 token id; null before the first registration. */
  tokenId?: bigint | number | null;
  /** The agent key K in its Solana address form, bound in CIS-8. */
  agentKey?: { solanaAddress: string; did: string };
  provider: { organization: string; url: string };
  /** A2A JSON-RPC endpoint of the agent. */
  a2aUrl: string;
  /** x402-protected endpoint the agent sells through, if any. */
  x402Url?: string;
  documentationUrl?: string;
  skills: Skill[];
};

export type BuiltCard = { card: Record<string, unknown>; json: string; bytes: Uint8Array; sha256: string };

function badgeExtension(input: AgentCardInput) {
  const badge = input.tokenId === undefined || input.tokenId === null ? null : badgeOf(input.tokenId);
  const params: Record<string, unknown> = {
    tokenAddress: badge ? caip19Badge(badge) : null,
    owner: { account: caip10Account(input.owner) },
  };
  if (input.wallet) params.agentWallet = caip10Account(input.wallet);
  params.contracts = { cis8004: caip10Contract(REGISTRY.cis8004), cis8: caip10Contract(REGISTRY.cis8) };
  if (input.agentKey)
    params.externalReference = {
      kind: 'Cis8',
      namespace: AGENT_KEY_BINDING.namespace,
      identifier: input.agentKey.solanaAddress,
      contractAddress: caip10Contract(REGISTRY.cis8),
    };
  const services: Record<string, string> = { a2a: input.a2aUrl };
  if (input.x402Url) services.x402 = input.x402Url;
  params.services = services;
  params.verify = 'Resolve tokenAddress via CIS-8004 agent_of; confirm owner + status is Active + card SHA-256 equals metadata_hash.';
  params.verification = {
    service: REGISTRY_SERVICE.name,
    // Before minting there is no badge yet, so the hosted check is keyed on the owner account.
    verifyUrl: `${REGISTRY_SERVICE.rest}/badge-check/${badge ?? input.owner}`,
    mcp: REGISTRY_SERVICE.mcp,
    docs: BADGE_DOCS_URL,
  };
  return {
    uri: BADGE_EXTENSION_URI,
    description: 'Verified by Concordium badge — on-chain agent identity in a CIS-8004 registry',
    required: false,
    params,
  };
}

export function buildAgentCard(input: AgentCardInput): Record<string, unknown> {
  if (input.name.length < 1 || input.name.length > 128) throw new Error('card name must be 1-128 characters');
  if (input.description.length < 1 || input.description.length > 2048) throw new Error('card description must be 1-2048 characters');
  const ids = new Set<string>();
  for (const s of input.skills) {
    if (ids.has(s.id)) throw new Error(`duplicate skill id ${s.id}`);
    ids.add(s.id);
  }

  const services: { name: string; endpoint: string; version?: string }[] = [{ name: 'A2A', endpoint: input.cardUrl, version: '1.0' }];
  if (input.x402Url) services.push({ name: 'x402', endpoint: input.x402Url, version: '1' });
  if (input.agentKey) services.push({ name: 'DID', endpoint: input.agentKey.did });
  if (input.wallet) services.push({ name: 'agentWallet', endpoint: caip10Account(input.wallet) });

  const card: Record<string, unknown> = {
    type: ERC8004_REGISTRATION_TYPE,
    name: input.name,
    description: input.description,
    version: input.version,
    provider: { organization: input.provider.organization, url: input.provider.url },
    supportedInterfaces: [{ url: input.a2aUrl, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
    capabilities: { streaming: false, pushNotifications: false, extensions: [badgeExtension(input)] },
    defaultInputModes: ['application/json', 'text/plain'],
    defaultOutputModes: ['application/json', 'text/plain'],
    skills: input.skills.map((s) => ({ id: s.id, name: s.name, description: s.description, tags: [...s.tags] })),
    services,
    x402Support: true,
    active: true,
    registrations:
      input.tokenId === undefined || input.tokenId === null
        ? []
        : [{ agentId: Number(input.tokenId), agentRegistry: caip10Contract(REGISTRY.cis8004) }],
  };
  if (input.documentationUrl) card.documentationUrl = input.documentationUrl;
  return card;
}

/** Canonical bytes of a card: two-space indented JSON, UTF-8, trailing newline. */
export function serializeCard(card: Record<string, unknown>): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(card, null, 2) + '\n');
}

export function buildCardBytes(input: AgentCardInput): BuiltCard {
  const card = buildAgentCard(input);
  const bytes = serializeCard(card);
  return { card, json: new TextDecoder().decode(bytes), bytes, sha256: sha256Hex(bytes) };
}

// ------------------------------------------------------------------ Stubborn agents

export type AgentRole = 'box-office' | 'fan';

export const BOX_OFFICE_SKILLS: Skill[] = [
  {
    id: 'sell-tickets',
    name: 'Sell tickets',
    description:
      'Quotes and sells match tickets to fan agents. Payment is CCD over x402. The buying agent must carry a live Verified by Concordium badge and prove age and residency with its owner\'s credentials before a ticket is issued.',
    tags: ['tickets', 'x402', 'ccd', 'checkout'],
  },
  {
    id: 'resale',
    name: 'Face-value resale',
    description:
      'Runs the official resale market. A returned ticket is reissued to another verified fan at no more than face value, and the original ticket is cancelled.',
    tags: ['tickets', 'resale', 'face-value'],
  },
  {
    id: 'gate-pass',
    name: 'Gate pass',
    description: 'Issues a short-lived gate pass for a ticket held by the presenting fan agent, checked at the turnstile against the agent key.',
    tags: ['tickets', 'entry', 'gate'],
  },
];

export const FAN_SKILLS: Skill[] = [
  {
    id: 'buy-tickets',
    name: 'Buy tickets',
    description:
      'Finds a match, verifies the box office\'s badge on chain and pays over x402 from the agent\'s own wallet, within limits set by the fan.',
    tags: ['tickets', 'x402', 'ccd', 'buyer'],
  },
  {
    id: 'list-resale',
    name: 'List for resale',
    description: 'Hands a ticket the fan cannot use back to the official resale market at face value.',
    tags: ['tickets', 'resale'],
  },
  {
    id: 'gate-pass',
    name: 'Present gate pass',
    description: 'Requests the fan\'s gate pass on match day and presents it, signed with the agent key.',
    tags: ['tickets', 'entry', 'gate'],
  },
];

export const PUBLIC_BASE_URL = 'https://stubborn-rayyer.vercel.app';

export type StubbornAgentInput = {
  slug: string;
  role: AgentRole;
  /** Display name of the owner, e.g. "Mikkel". Ignored for the box office. */
  ownerName?: string;
  owner: string;
  wallet?: string;
  tokenId?: bigint | number | null;
  agentKey?: { solanaAddress: string; did: string };
  baseUrl?: string;
  version?: string;
};

export const cardUrlOf = (slug: string, baseUrl = PUBLIC_BASE_URL) => `${baseUrl}/agents/${slug}.json`;

/** Card input for one of our agents; endpoints follow the public site layout. */
export function stubbornCardInput(a: StubbornAgentInput): AgentCardInput {
  const base = a.baseUrl ?? PUBLIC_BASE_URL;
  const common = {
    version: a.version ?? '1.0.0',
    cardUrl: cardUrlOf(a.slug, base),
    owner: a.owner,
    wallet: a.wallet,
    tokenId: a.tokenId,
    agentKey: a.agentKey,
    documentationUrl: base,
  };
  if (a.role === 'box-office')
    return {
      ...common,
      name: 'Stubborn Box Office',
      description:
        'Box office agent of Stubborn Box Office ApS. Sells match tickets only to verified fan agents, runs face-value resale and issues gate passes. Owned by a business identity on Concordium; payments go to a dedicated wallet.',
      provider: { organization: 'Stubborn Box Office ApS', url: base },
      a2aUrl: `${base}/api/a2a/${a.slug}`,
      x402Url: `${base}/api/x402/tickets`,
      skills: BOX_OFFICE_SKILLS,
    };
  const who = a.ownerName ?? 'a fan';
  return {
    ...common,
    name: `${who}'s ticket agent`,
    description: `Ticket agent acting for ${who}. Buys match tickets from verified box offices over x402, lists unused tickets for face-value resale and presents the gate pass. Owned by ${who}'s own Concordium account; pays from a dedicated wallet opened under the same identity.`,
    provider: { organization: 'Stubborn', url: base },
    a2aUrl: `${base}/api/a2a/${a.slug}`,
    skills: FAN_SKILLS,
  };
}
