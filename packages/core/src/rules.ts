/**
 * Who may buy which seat. The box office asks every buying agent the same questions, in this order, and records
 * the answer to each one; a sale goes ahead only when every question it needs comes back yes.
 *
 * The answers come from two places: the Agent Registry on chain (who stands behind the agent, and is it still
 * theirs) and a fresh zero-knowledge presentation of the fan's Verified Fan credential (what the box office may
 * know about the fan: an adult, a resident of the home country, nothing else).
 */
import type { EventInfo, Section, Zone } from './venue.ts';

export type CheckCode =
  | 'agent.registered'
  | 'agent.active'
  | 'agent.card'
  | 'agent.keyBinding'
  | 'agent.wallet'
  | 'owner.identity'
  | 'fan.credential'
  | 'fan.boundToAgent'
  | 'zone.home'
  | 'zone.adult'
  | 'cap.perFan'
  | 'sale.open'
  | 'resale.holds'
  | 'resale.price';

export interface Check {
  code: CheckCode;
  ok: boolean;
  detail: string;
}

/** What the registry says about the agent, read from finalized chain state. */
export interface RegistryFacts {
  tokenId: bigint | null;
  active: boolean;
  /** SHA-256 of the Agent Card as served equals the hash committed on chain. */
  cardMatches: boolean;
  ownerAccount: string | null;
  /** The identity provider that vouched for the owner account, read from the account's credentials. */
  ownerIdentity: { provider: number; providerName: string; business: boolean; validTo?: string } | null;
  /** The key that signed this request is the agent's CIS-8 key, still bound to the same owner. */
  keyBound: boolean;
  /** The paying account is the agent's registered payment wallet. */
  walletMatches: boolean;
}

/** What the fan's credential proves, from a verified presentation bound to this purchase. */
export interface FanClaims {
  valid: boolean;
  status: 'active' | 'revoked' | 'expired' | 'not-yet-active' | 'unknown';
  fanId: string | null;
  adult: boolean;
  homeFan: boolean;
  /** CIS-8004 token id the credential was issued for. */
  agentId: bigint | null;
  /** Web3 ID holder key of the credential (hex). */
  holderKey: string | null;
  reason?: string;
  /** The proven statements and revealed attributes, for the record (no personal data: the credential holds none). */
  proof?: { credentialId: string; registry: string; status: string; proven: { type: string; attribute: string; detail?: string }[]; revealed: Record<string, string> };
}

export interface Policy {
  /** Identity providers whose owners we accept. Testnet's test providers are accepted on testnet only. */
  acceptedProviders: number[];
  /** Whether personal (non-business) owners may buy. Box offices sell to people; this stays true. */
  acceptPersonalOwners: boolean;
}

export const TESTNET_POLICY: Policy = { acceptedProviders: [0, 2, 3, 4, 5], acceptPersonalOwners: true };
/** On mainnet: Notabene (1), Digital Trust Solutions (2), Global FinReg (3), per the mainnet wallet proxy. */
export const MAINNET_POLICY: Policy = { acceptedProviders: [1, 2, 3], acceptPersonalOwners: true };

export interface PurchaseRequest {
  event: EventInfo;
  section: Section;
  quantity: number;
  /** Tickets this fan already holds for the event (sales + resale purchases − resales). */
  alreadyHeld: number;
  now: Date;
  /** The agent key that signed the request (hex). */
  requestKey: string;
  /** Holder key of the Verified Fan credential the box office issued to this agent (null if none on record). */
  fanHolderOnRecord: string | null;
}

export const ZONE_NEEDS: Record<Zone, CheckCode[]> = {
  home: ['zone.home'],
  away: [],
  side: [],
  family: [],
  lounge18: ['zone.adult'],
};

export interface Decision {
  ok: boolean;
  checks: Check[];
  /** The first failing check, for a one-line refusal. */
  refusal?: Check;
}

export function decide(registry: RegistryFacts, fan: FanClaims, req: PurchaseRequest, policy: Policy): Decision {
  const checks: Check[] = [];
  const add = (code: CheckCode, ok: boolean, detail: string) => checks.push({ code, ok, detail });

  add('agent.registered', registry.tokenId !== null, registry.tokenId !== null ? `agent #${registry.tokenId}` : 'not in the Agent Registry');
  add('agent.active', registry.active, registry.active ? 'Active' : 'revoked by its owner');
  add('agent.card', registry.cardMatches, registry.cardMatches ? 'card matches its on-chain hash' : 'card differs from the hash on chain');
  add('agent.keyBinding', registry.keyBound, registry.keyBound ? 'request signed by the agent’s CIS-8 key' : 'request key is not the agent’s bound key');
  add('agent.wallet', registry.walletMatches, registry.walletMatches ? 'pays from its registered wallet' : 'payer is not the agent’s registered wallet');

  const id = registry.ownerIdentity;
  const idOk = !!id && policy.acceptedProviders.includes(id.provider) && (id.business || policy.acceptPersonalOwners) && !expired(id.validTo, req.now);
  add('owner.identity', idOk, id ? `${id.business ? 'business' : 'person'} verified by ${id.providerName}${id.validTo ? `, valid to ${id.validTo}` : ''}` : 'owner has no identity credential');

  add('fan.credential', fan.valid && fan.status === 'active', fan.valid ? `Verified Fan credential ${fan.status}` : fan.reason ?? 'no valid Verified Fan presentation');
  const bound =
    fan.agentId !== null && registry.tokenId !== null && fan.agentId === registry.tokenId &&
    !!fan.holderKey && !!req.fanHolderOnRecord && fan.holderKey.toLowerCase() === req.fanHolderOnRecord.toLowerCase();
  add('fan.boundToAgent', bound, bound ? `credential issued to agent #${registry.tokenId}` : !fan.valid ? 'no valid credential to match against this agent' : 'credential was issued to another agent');

  for (const need of ZONE_NEEDS[req.section.zone]) {
    if (need === 'zone.home') add(need, fan.homeFan, fan.homeFan ? 'home-country resident' : 'home end is reserved for home-country residents');
    if (need === 'zone.adult') add(need, fan.adult, fan.adult ? 'over 18' : 'the lounge serves alcohol: 18+ only');
  }

  const total = req.alreadyHeld + req.quantity;
  add('cap.perFan', total <= req.event.perFanCap, `${total} of ${req.event.perFanCap} per fan`);
  const open = req.now < new Date(req.event.startsAt);
  add('sale.open', open, open ? 'sale open' : 'the match has started');

  const refusal = checks.find((c) => !c.ok);
  return { ok: !refusal, checks, refusal };
}

/**
 * The common check across the field today: the hosted badge check alone (registered, Active, card intact).
 * Kept as the control in our evaluation so every refusal can be compared with what a badge-only gate lets through.
 */
export function badgeOnly(registry: RegistryFacts): Decision {
  const checks: Check[] = [
    { code: 'agent.registered', ok: registry.tokenId !== null, detail: 'badge resolves' },
    { code: 'agent.active', ok: registry.active, detail: 'Active' },
    { code: 'agent.card', ok: registry.cardMatches, detail: 'card hash' },
  ];
  const refusal = checks.find((c) => !c.ok);
  return { ok: !refusal, checks, refusal };
}

function expired(validTo: string | undefined, now: Date): boolean {
  if (!validTo) return false;
  // Identity validity is given as YYYYMM; it lapses at the end of that month.
  const m = /^(\d{4})(\d{2})$/.exec(validTo);
  if (!m) return false;
  const end = new Date(Date.UTC(Number(m[1]), Number(m[2]), 1));
  return now >= end;
}
