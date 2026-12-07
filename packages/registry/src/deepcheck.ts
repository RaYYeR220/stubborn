// Pure evaluation of the checks a counterparty runs before dealing with an agent. The evidence is
// gathered from finalised chain state and the served Agent Card by `deepCheck` in read.ts; keeping
// the verdict logic free of I/O makes it easy to test and to explain.
//
// Steps 1-7 follow the verifier checklist in Concordium's "AI Agent Custody" guide. The rest are
// ours: what the card claims must match the chain, the owner must hold a live identity from a known
// identity provider (business vs personal), the payment wallet must be a separate identity-backed account.

import { base58Decode, caip10Account, caip10Contract, caip19Badge, hex } from './codec.ts';
import {
  BADGE_EXTENSION_URI,
  IDENTITY_PROVIDERS,
  REGISTRY,
  TRUSTED_MODULE_REFS,
  TRUSTED_REGISTRIES,
  type ContractRef,
  type IdpKind,
} from './constants.ts';

export type ExternalKeyRef = { contract: ContractRef; namespace: string; keyType: string; publicKeyHex: string };

export type AgentRecord = {
  tokenId: bigint;
  badge: string;
  owner: string;
  agentUri?: string;
  metadataHashHex?: string;
  externalReference?: ExternalKeyRef;
  agentWallet?: string;
  status: 'Active' | 'Revoked';
  /** On-chain metadata, values hex-encoded. */
  metadata: Record<string, string>;
  registeredAt: string;
  revokedAt?: string;
  revocationReason?: string;
};

export type Cis8Registration = {
  owner: string;
  status: 'Active' | 'Revoked';
  proofScheme: string;
  namespace: string;
  keyType: string;
  publicKeyHex: string;
  metadata: Record<string, string>;
  lastUpdated: string;
};

export type FetchedCard = {
  url: string;
  status: number;
  sha256?: string;
  bytes?: number;
  contentType?: string;
  json?: any;
  error?: string;
};

export type CredentialIdentity = {
  index: number;
  ipIdentity: number;
  idpName: string;
  kind: IdpKind | 'unknown';
  /** `YYYYMM` as recorded in the credential policy. */
  validTo: string;
  createdAt: string;
  expired: boolean;
};

export type AccountIdentity = {
  address: string;
  exists: boolean;
  threshold?: number;
  credentials: CredentialIdentity[];
};

export type DeepCheckEvidence = {
  input: string;
  /** Finalised block all chain reads were taken at. */
  blockHash?: string;
  badge?: string;
  tokenId?: bigint;
  registry?: ContractRef;
  parseError?: string;
  standards?: Record<string, boolean>;
  standardsError?: string;
  moduleRefs?: { cis8004?: string; cis8?: string };
  moduleError?: string;
  agent?: AgentRecord | null;
  agentError?: string;
  /** CIS-2 balance of the recorded owner for this token (1 for the current owner of an NFT). */
  ownerBalance?: bigint;
  ownerBalanceError?: string;
  card?: FetchedCard;
  cis8?: Cis8Registration | null;
  cis8Error?: string;
  wallet?: string | null;
  walletError?: string;
  ownerIdentity?: AccountIdentity;
  ownerIdentityError?: string;
  walletIdentity?: AccountIdentity;
  walletIdentityError?: string;
  now: Date;
};

export type DeepCheckOptions = {
  /** Public key the agent must have bound in CIS-8 (hex, Solana address or did:ccd pkc). */
  expectHolderKey?: string;
  /** Account payments to this agent must go to. */
  expectPayTo?: string;
  /** Account that must own the agent. */
  expectOwner?: string;
  /** Kind of identity the owner must hold. */
  expectOwnerKind?: IdpKind;
  trustedModuleRefs?: { cis8004?: readonly string[]; cis8?: readonly string[] };
  trustedRegistries?: readonly ContractRef[];
  /** Identity providers accepted for the owner and wallet accounts. Defaults to all known ones. */
  trustedIdps?: readonly number[];
  /** Fail when the agent has no CIS-8 external key. Default true. */
  requireExternalKey?: boolean;
  /** Fail when the payment wallet is the owner account itself. Default false. */
  requireSeparateWallet?: boolean;
};

export type CheckResult = { check: string; ok: boolean; detail: string };

export type DeepCheckReport = {
  ok: boolean;
  badge?: string;
  tokenId?: string;
  owner?: string;
  wallet?: string | null;
  blockHash?: string;
  checkedAt: string;
  checks: CheckResult[];
};

export const CHECK = {
  registry: 'registry trusted, implements CIS-8004',
  active: 'agent status Active',
  owner: 'current CIS-2 owner',
  cardHash: 'card SHA-256 = metadata_hash',
  cardClaims: 'card claims match chain',
  cis8: 'CIS-8 binding live, same owner',
  holderKey: 'bound key = expected holder key',
  wallet: 'payment wallet',
  separateWallet: 'wallet separate from owner',
  module: 'contract module refs trusted',
  ownerIdp: 'owner identity provider + validity',
  ownerKind: 'owner business vs personal',
  walletIdp: 'wallet identity-backed',
} as const;

const sameRef = (a: ContractRef, b: ContractRef) => a.index === b.index && a.subindex === b.subindex;
const fmtRef = (c: ContractRef) => `<${c.index},${c.subindex}>`;
const fmtValidTo = (v: string) => (/^\d{6}$/.test(v) ? `${v.slice(0, 4)}-${v.slice(4)}` : v);

/** Normalises a public key given as hex, Solana/base58 address or `did:ccd:<net>:pkc:<hex>`. */
export function normalizePublicKey(key: string): string {
  const k = key.trim();
  const did = k.match(/^did:ccd:[a-z]+:pkc:([0-9a-fA-F]{64})$/);
  if (did) return did[1].toLowerCase();
  if (/^[0-9a-fA-F]{64}$/.test(k)) return k.toLowerCase();
  return hex(base58Decode(k));
}

function describeIdentity(id: AccountIdentity | undefined, trusted: readonly number[] | undefined) {
  const live = (id?.credentials ?? []).filter((c) => !c.expired && (trusted ? trusted.includes(c.ipIdentity) : c.kind !== 'unknown'));
  return { live, primary: live[0] ?? id?.credentials[0] };
}

export function describeCredential(c: CredentialIdentity | undefined) {
  return c ? `${c.idpName} (ip ${c.ipIdentity}), valid to ${fmtValidTo(c.validTo)}${c.expired ? ' EXPIRED' : ''}` : 'no credentials';
}

/** Turns gathered evidence into an ordered list of pass/fail checks. */
export function evaluateDeepCheck(ev: DeepCheckEvidence, opts: DeepCheckOptions = {}): CheckResult[] {
  const out: CheckResult[] = [];
  const add = (check: string, ok: boolean, detail: string) => out.push({ check, ok, detail });
  const agent = ev.agent ?? undefined;
  const trustedRegistries = opts.trustedRegistries ?? TRUSTED_REGISTRIES;

  // 1. Token address parses; the registry is one we trust and it implements CIS-8004.
  if (ev.parseError || !ev.registry) {
    add(CHECK.registry, false, `cannot parse badge "${ev.input}": ${ev.parseError ?? 'unknown'}`);
  } else {
    const trusted = trustedRegistries.some((r) => sameRef(r, ev.registry!));
    const std = ev.standards;
    const implements_ = !!std && std['CIS-0'] !== false && std['CIS-2'] === true && std['CIS-8004'] === true;
    add(
      CHECK.registry,
      trusted && implements_,
      [
        `${ev.badge} -> registry ${fmtRef(ev.registry)} token ${ev.tokenId}`,
        trusted ? 'trusted' : 'NOT a trusted registry',
        ev.standardsError
          ? `CIS-0 query failed: ${ev.standardsError}`
          : `supports ${Object.entries(std ?? {})
              .map(([k, v]) => `${k}${v ? '' : ' (no)'}`)
              .join(', ')}`,
      ].join('; ')
    );
  }

  // 2. Status Active.
  if (ev.agentError) add(CHECK.active, false, `agentOf failed: ${ev.agentError}`);
  else if (!agent) add(CHECK.active, false, 'no agent at this token id');
  else
    add(
      CHECK.active,
      agent.status === 'Active',
      agent.status === 'Active'
        ? `Active since ${agent.registeredAt}`
        : `Revoked ${agent.revokedAt ?? ''}${agent.revocationReason ? ` (${agent.revocationReason})` : ''}`
    );

  // 3. Current CIS-2 owner, read from the token ledger rather than from the card.
  if (!agent) add(CHECK.owner, false, 'no agent record');
  else {
    const holds = ev.ownerBalance === 1n;
    const expected = !opts.expectOwner || opts.expectOwner === agent.owner;
    add(
      CHECK.owner,
      holds && expected,
      [
        `${agent.owner}`,
        ev.ownerBalanceError ? `balanceOf failed: ${ev.ownerBalanceError}` : `balanceOf = ${ev.ownerBalance ?? '?'}`,
        opts.expectOwner ? (expected ? 'as expected' : `expected ${opts.expectOwner}`) : '',
      ]
        .filter(Boolean)
        .join('; ')
    );
  }

  // 4. Card hashed exactly as served equals the on-chain anchor.
  const card = ev.card;
  if (!agent?.agentUri) add(CHECK.cardHash, false, 'agent has no agent_uri');
  else if (!agent.metadataHashHex) add(CHECK.cardHash, false, 'agent has no metadata_hash');
  else if (!card || card.status !== 200 || !card.sha256)
    add(CHECK.cardHash, false, `${agent.agentUri} -> ${card?.error ?? `HTTP ${card?.status ?? '?'}`}`);
  else
    add(
      CHECK.cardHash,
      card.sha256 === agent.metadataHashHex,
      card.sha256 === agent.metadataHashHex
        ? `${card.sha256.slice(0, 16)}… over ${card.bytes} bytes served at ${agent.agentUri}`
        : `served ${card.sha256} != on-chain ${agent.metadataHashHex}`
    );

  // 4b. What the card says about the agent agrees with the chain (owner, badge, wallet, key).
  if (agent && card?.status === 200 && card.json) {
    const problems: string[] = [];
    const ext = (card.json.capabilities?.extensions ?? []).find((e: any) => e?.uri === BADGE_EXTENSION_URI);
    const params = ext?.params ?? card.json.concordium;
    if (!params) problems.push('no Concordium badge in card');
    else {
      if (params.tokenAddress !== caip19Badge(agent.badge)) problems.push(`tokenAddress ${params.tokenAddress}`);
      if (params.owner?.account !== caip10Account(agent.owner)) problems.push(`owner ${params.owner?.account}`);
      if (params.contracts?.cis8004 !== caip10Contract(ev.registry ?? REGISTRY.cis8004))
        problems.push(`contracts.cis8004 ${params.contracts?.cis8004}`);
      if (params.agentWallet && agent.agentWallet && params.agentWallet !== caip10Account(agent.agentWallet))
        problems.push(`agentWallet ${params.agentWallet}`);
      const claimedKey = params.externalReference?.identifier;
      if (claimedKey && agent.externalReference) {
        try {
          if (normalizePublicKey(claimedKey) !== agent.externalReference.publicKeyHex)
            problems.push(`externalReference ${claimedKey}`);
        } catch {
          problems.push(`externalReference identifier unreadable: ${claimedKey}`);
        }
      }
    }
    const regs: any[] = Array.isArray(card.json.registrations) ? card.json.registrations : [];
    const registryId = caip10Contract(ev.registry ?? REGISTRY.cis8004);
    if (!regs.some((r) => String(r?.agentId) === String(agent.tokenId) && r?.agentRegistry === registryId))
      problems.push('no matching ERC-8004 registrations entry');
    if (card.json.active === false) problems.push('card says active=false');
    add(CHECK.cardClaims, problems.length === 0, problems.length ? `mismatch: ${problems.join('; ')}` : 'badge, owner, wallet, key and registrations agree');
  } else {
    add(CHECK.cardClaims, false, card?.error ? `card unreadable: ${card.error}` : 'card not available');
  }

  // 5. The CIS-8 binding the agent points at still exists, is Active and has the same owner.
  const ref = agent?.externalReference;
  const requireKey = opts.requireExternalKey ?? true;
  if (!agent) add(CHECK.cis8, false, 'no agent record');
  else if (!ref) add(CHECK.cis8, !requireKey, 'agent has no external key reference');
  else if (ev.cis8Error) add(CHECK.cis8, false, `ownerOfKey failed: ${ev.cis8Error}`);
  else {
    const reg = ev.cis8;
    const refTrusted = sameRef(ref.contract, REGISTRY.cis8);
    const ok = refTrusted && !!reg && reg.status === 'Active' && reg.owner === agent.owner;
    add(
      CHECK.cis8,
      ok,
      [
        `${ref.namespace} ${ref.keyType} ${ref.publicKeyHex.slice(0, 16)}…`,
        refTrusted ? '' : `points at untrusted registry ${fmtRef(ref.contract)}`,
        !reg ? 'NO binding in CIS-8' : `${reg.status}, ${reg.proofScheme}, owner ${reg.owner === agent.owner ? 'matches' : `${reg.owner} != ${agent.owner}`}`,
      ]
        .filter(Boolean)
        .join('; ')
    );
  }

  if (opts.expectHolderKey !== undefined) {
    let expected = '';
    try {
      expected = normalizePublicKey(opts.expectHolderKey);
    } catch {
      expected = '';
    }
    const actual = ref?.publicKeyHex;
    add(
      CHECK.holderKey,
      !!expected && actual === expected && ev.cis8?.status === 'Active',
      actual === expected ? `${expected.slice(0, 16)}… bound and live` : `bound ${actual ?? 'none'} != expected ${expected || opts.expectHolderKey}`
    );
  }

  // 6. Payment wallet, when value moves.
  const wallet = ev.walletError ? undefined : (ev.wallet ?? agent?.agentWallet ?? null);
  if (ev.walletError) add(CHECK.wallet, false, `getAgentWallet failed: ${ev.walletError}`);
  else if (!wallet) add(CHECK.wallet, false, 'no payment wallet set');
  else if (opts.expectPayTo && opts.expectPayTo !== wallet) add(CHECK.wallet, false, `${wallet} != expected payTo ${opts.expectPayTo}`);
  else add(CHECK.wallet, true, `${wallet}${opts.expectPayTo ? ' = expected payTo' : ''}`);

  if (opts.requireSeparateWallet)
    add(
      CHECK.separateWallet,
      !!wallet && !!agent && wallet !== agent.owner,
      wallet && agent && wallet === agent.owner ? 'wallet is the owner account' : 'dedicated payment account'
    );

  // 7. Module references of both registries are the code we reviewed.
  const trustedRefs = {
    cis8004: opts.trustedModuleRefs?.cis8004 ?? TRUSTED_MODULE_REFS.cis8004,
    cis8: opts.trustedModuleRefs?.cis8 ?? TRUSTED_MODULE_REFS.cis8,
  };
  if (ev.moduleError || !ev.moduleRefs) add(CHECK.module, false, `instance info failed: ${ev.moduleError ?? 'unknown'}`);
  else {
    const a = ev.moduleRefs.cis8004 && trustedRefs.cis8004.includes(ev.moduleRefs.cis8004);
    const b = ev.moduleRefs.cis8 && trustedRefs.cis8.includes(ev.moduleRefs.cis8);
    add(
      CHECK.module,
      !!a && !!b,
      `CIS-8004 ${ev.moduleRefs.cis8004?.slice(0, 12)}…${a ? '' : ' UNTRUSTED'}, CIS-8 ${ev.moduleRefs.cis8?.slice(0, 12)}…${b ? '' : ' UNTRUSTED'}`
    );
  }

  // Owner identity, read from the owner account's credentials on chain.
  const trustedIdps = opts.trustedIdps;
  const owner = describeIdentity(ev.ownerIdentity, trustedIdps);
  if (ev.ownerIdentityError) add(CHECK.ownerIdp, false, `getAccountInfo failed: ${ev.ownerIdentityError}`);
  else if (!ev.ownerIdentity?.exists) add(CHECK.ownerIdp, false, 'owner account not found');
  else add(CHECK.ownerIdp, owner.live.length > 0, describeCredential(owner.primary));

  const kind = owner.primary?.kind;
  if (opts.expectOwnerKind) add(CHECK.ownerKind, kind === opts.expectOwnerKind, `${kind ?? 'unknown'}${kind === opts.expectOwnerKind ? '' : `, expected ${opts.expectOwnerKind}`}`);
  else add(CHECK.ownerKind, !!kind && kind !== 'unknown', kind ?? 'unknown');

  if (wallet && wallet !== agent?.owner) {
    const w = describeIdentity(ev.walletIdentity, trustedIdps);
    if (ev.walletIdentityError) add(CHECK.walletIdp, false, `getAccountInfo failed: ${ev.walletIdentityError}`);
    else if (!ev.walletIdentity?.exists) add(CHECK.walletIdp, false, 'wallet account not found');
    else {
      const sameIdp = owner.primary && w.primary && owner.primary.ipIdentity === w.primary.ipIdentity;
      add(CHECK.walletIdp, w.live.length > 0, `${describeCredential(w.primary)}${sameIdp ? ', same IdP as owner' : ''}`);
    }
  }

  return out;
}

export function idpOf(ipIdentity: number): { name: string; kind: IdpKind | 'unknown' } {
  return IDENTITY_PROVIDERS[ipIdentity] ?? { name: `Identity provider ${ipIdentity}`, kind: 'unknown' };
}

export function summarize(ev: DeepCheckEvidence, checks: CheckResult[]): DeepCheckReport {
  return {
    ok: checks.every((c) => c.ok),
    badge: ev.badge,
    tokenId: ev.tokenId?.toString(),
    owner: ev.agent?.owner,
    wallet: ev.wallet ?? ev.agent?.agentWallet ?? null,
    blockHash: ev.blockHash,
    checkedAt: ev.now.toISOString(),
    checks,
  };
}

/** Fixed-width text table of check results, for logs and terminals. */
export function formatChecks(checks: CheckResult[]): string {
  const w = Math.max(...checks.map((c) => c.check.length));
  return checks.map((c) => `${c.ok ? 'PASS' : 'FAIL'}  ${c.check.padEnd(w)}  ${c.detail}`).join('\n');
}
