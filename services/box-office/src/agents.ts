/**
 * What the box office asks the Agent Registry before dealing with an agent. Every answer comes from one finalized
 * block: the registry entry, its owner on the CIS-2 ledger, the Agent Card as served against its on-chain hash,
 * the CIS-8 binding of the key that signed the request, the registered payment wallet, and the identity provider
 * that vouched for the owner account. The hosted badge check covers the first few; the rest are ours.
 */
import { CHECK, evaluateDeepCheck, gatherEvidence, type CheckResult, type DeepCheckEvidence } from '@stubborn/registry';
import type { Check, CheckCode, RegistryFacts } from '@stubborn/core';
import type { AgentFactsReader } from './office.ts';

/** Which registry checks answer which of our questions. */
const GROUPS: [CheckCode, string[]][] = [
  ['agent.registered', [CHECK.registry, CHECK.module]],
  ['agent.active', [CHECK.active, CHECK.owner]],
  ['agent.card', [CHECK.cardHash, CHECK.cardClaims]],
  ['agent.keyBinding', [CHECK.cis8, CHECK.holderKey]],
  ['agent.wallet', [CHECK.wallet, CHECK.walletIdp]],
  ['owner.identity', [CHECK.ownerIdp, CHECK.ownerKind]],
];

export function factsFromEvidence(ev: DeepCheckEvidence, raw: CheckResult[], hasPayer: boolean): RegistryFacts & { checks: Check[]; wallet: string | null; evidence: CheckResult[] } {
  const get = (name: string) => raw.find((c) => c.check === name);
  const all = (names: string[]) => names.map(get).filter((c): c is CheckResult => !!c);
  const passes = (names: string[]) => {
    const found = all(names);
    return found.length > 0 && found.every((c) => c.ok);
  };
  const checks: Check[] = GROUPS.map(([code, names]) => {
    if (code === 'agent.registered' && !ev.agent) return { code, ok: false, detail: ev.agentError ? `not in the Agent Registry (${ev.agentError})` : 'not in the Agent Registry' };
    const found = all(names);
    const ok = code === 'agent.wallet' && !hasPayer ? passes([CHECK.walletIdp]) || found.length === 0 : found.length > 0 && found.every((c) => c.ok);
    const detail = found.length ? found.map((c) => c.detail).join(' · ') : 'not checked';
    return { code, ok, detail };
  });
  const ownerCred = ev.ownerIdentity?.credentials.find((c) => !c.expired) ?? ev.ownerIdentity?.credentials[0];
  return {
    tokenId: ev.agent ? ev.agent.tokenId : null,
    active: ev.agent?.status === 'Active' && passes([CHECK.active]),
    cardMatches: passes([CHECK.cardHash, CHECK.cardClaims]),
    ownerAccount: ev.agent?.owner ?? null,
    ownerIdentity: ownerCred
      ? { provider: ownerCred.ipIdentity, providerName: ownerCred.idpName, business: ownerCred.kind === 'business', validTo: ownerCred.validTo }
      : null,
    keyBound: passes([CHECK.cis8, CHECK.holderKey]),
    walletMatches: hasPayer ? passes([CHECK.wallet]) : true,
    wallet: ev.wallet ?? null,
    checks,
    evidence: raw,
  };
}

export class RegistryAgents implements AgentFactsReader {
  async facts(tokenId: string, ctx: { requestKey: string; payer?: string }) {
    const ev = await gatherEvidence(tokenId);
    const raw = evaluateDeepCheck(ev, { expectHolderKey: ctx.requestKey, expectPayTo: ctx.payer, requireExternalKey: true });
    return factsFromEvidence(ev, raw, !!ctx.payer);
  }
}
