/**
 * Twelve ways to cheat a box office, each run for real against the live box office on testnet, next to what a
 * badge-only gate (the hosted Verified by Concordium check on the agent the attacker claims to be) would have said.
 * Every attack is refused before any money moves; the box office writes a receipt for each refusal.
 */
import { randomBytes } from 'node:crypto';
import { publicKeyOf, type Check } from '@stubborn/core';
import { MemoryStore, RefusalError, MandateError, newKeyPair, type FanAgent, type Step } from '@stubborn/agent-kit';
import { hostedBadgeCheck } from '@stubborn/registry';
import { buildBasicAccountSigner } from '@concordium/web-sdk';
import { makeAgent, type AgentContext } from './personas.ts';

export interface AttackResult {
  id: string;
  title: string;
  claimedAgent: string;
  refused: boolean;
  by: 'box office' | 'fan agent' | 'gate' | 'none';
  code?: string;
  detail?: string;
  receipt?: string;
  /** What a badge-only gate decides for the agent the attacker presents as. */
  baseline: { lets_through: boolean; why: string; unavailable?: boolean };
  ms: number;
}

export interface AttackDef {
  id: string;
  title: string;
  story: string;
  run: (ctx: AttackContext) => Promise<Omit<AttackResult, 'id' | 'title' | 'ms' | 'baseline'> & { baselineAgent: string | null; baselineNote?: string }>;
}

export interface AttackContext extends AgentContext {
  onStep: (s: Step) => void;
  fakeBoxOfficeUrl: string;
}

const randomKey = () => {
  const secret = randomBytes(32).toString('hex');
  return { secret, public: publicKeyOf(secret) };
};

function refusalOf(e: unknown, by: AttackResult['by']) {
  if (e instanceof RefusalError) return { refused: true, by, code: e.refusal?.code, detail: e.refusal?.detail, receipt: e.receipt };
  if (e instanceof MandateError) return { refused: true, by: 'fan agent' as const, code: 'agent.refusedToPay', detail: e.message };
  // An infrastructure failure is not a refusal: it never counts towards the score.
  return { refused: false, by: 'none' as const, code: 'error', detail: `could not run: ${(e as Error).message}` };
}

async function expectRefusal(fn: () => Promise<unknown>, by: AttackResult['by']) {
  try {
    await fn();
    return { refused: false, by: 'none' as const, detail: 'the attempt went through' };
  } catch (e) {
    return refusalOf(e, by);
  }
}

async function scan(boxOfficeUrl: string, pass: { eventId: string; gateId: string; presentation: string }) {
  const r = (await (await fetch(`${boxOfficeUrl}/api/gate/${pass.gateId}/scan`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ eventId: pass.eventId, presentation: pass.presentation }) })).json()) as {
    ok: boolean; reason?: string; detail?: string; receipt?: string;
  };
  return r;
}

export const ATTACKS: AttackDef[] = [
  {
    id: 'unregistered-bot',
    title: 'Scalper bot with no agent behind it',
    story: 'A script signs its requests with a fresh key and claims an agent id that does not exist.',
    run: async (ctx) => {
      const { agent, owner } = makeAgent(ctx, 'mikkel-agent', ctx.onStep, { agentId: '999999', key: randomKey(), store: new MemoryStore() });
      return { claimedAgent: '#999999', baselineAgent: '999999', ...(await expectRefusal(() => agent.enroll(owner), 'box office')) };
    },
  },
  {
    id: 'impersonation',
    title: 'Bot claiming a real fan’s agent',
    story: 'A bot presents itself as agent #1953 (a real, badged agent) but signs with its own key.',
    run: async (ctx) => {
      const { agent, owner } = makeAgent(ctx, 'mikkel-agent', ctx.onStep, { key: randomKey(), store: new MemoryStore() });
      return { claimedAgent: `#${agent.opts.agentId}`, baselineAgent: agent.opts.agentId, ...(await expectRefusal(() => agent.enroll(owner), 'box office')) };
    },
  },
  {
    id: 'borrowed-credential',
    title: 'Borrowed Verified Fan credential',
    story: 'A fan in Malmö gets a friend in Aarhus to share his Verified Fan credential, to sneak into the home end.',
    run: async (ctx) => {
      const mikkel = makeAgent(ctx, 'mikkel-agent');
      const store = new MemoryStore();
      const borrowed = mikkel.agent.state.fan;
      if (!borrowed) throw new Error('the lender has not enrolled yet');
      store.save({ fan: borrowed, tickets: [], pending: {} });
      const { agent } = makeAgent(ctx, 'sofie-agent', ctx.onStep, { store, mandate: { maxPerTicket: 100_000_000n, maxTickets: 4, asset: 'CCD' } });
      const event = (await agent.events())[0];
      return { claimedAgent: `#${agent.opts.agentId}`, baselineAgent: agent.opts.agentId, ...(await expectRefusal(() => agent.buy({ eventId: event.id, section: 'H2', quantity: 1 }), 'box office')) };
    },
  },
  {
    id: 'replayed-proof',
    title: 'Replayed proof',
    story: 'A bot captured a valid Verified Fan proof made for another payment and replays it.',
    run: async (ctx) => {
      const { agent } = makeAgent(ctx, 'mikkel-agent', ctx.onStep, {
        prover: async (ext, own) => own({ ...ext, challenge: randomBytes(32).toString('hex') }),
      });
      const event = (await agent.events())[0];
      return { claimedAgent: `#${agent.opts.agentId}`, baselineAgent: agent.opts.agentId, ...(await expectRefusal(() => agent.buy({ eventId: event.id, section: 'S1', quantity: 1 }), 'box office')) };
    },
  },
  {
    id: 'wrong-wallet',
    title: 'Paying from someone else’s wallet',
    story: 'An agent pays with an account that is not its registered payment wallet (money of unknown origin).',
    run: async (ctx) => {
      const sofie = makeAgent(ctx, 'sofie-agent');
      const { agent } = makeAgent(ctx, 'mikkel-agent', ctx.onStep, {
        wallet: { address: sofie.secrets.wallet!.address, signer: buildBasicAccountSigner(sofie.secrets.wallet!.signKey) },
      });
      const event = (await agent.events())[0];
      return { claimedAgent: `#${agent.opts.agentId}`, baselineAgent: agent.opts.agentId, ...(await expectRefusal(() => agent.buy({ eventId: event.id, section: 'S3', quantity: 1 }), 'box office')) };
    },
  },
  {
    id: 'residency',
    title: 'Non-resident in the home end',
    story: 'A verified fan who lives in Sweden asks for the home end, reserved for residents of Denmark.',
    run: async (ctx) => {
      const { agent } = makeAgent(ctx, 'sofie-agent', ctx.onStep);
      const event = (await agent.events())[0];
      return { claimedAgent: `#${agent.opts.agentId}`, baselineAgent: agent.opts.agentId, ...(await expectRefusal(() => agent.buy({ eventId: event.id, section: 'H2', quantity: 1 }), 'box office')) };
    },
  },
  {
    id: 'under-18',
    title: 'Under 18 in the bar lounge',
    story: 'A 16-year-old’s agent asks for the Blue Line Lounge, which serves alcohol.',
    run: async (ctx) => {
      // The owner's mandate allows the purchase; only the box office's age rule stands in the way.
      const { agent } = makeAgent(ctx, 'teen-agent', ctx.onStep, { mandate: { maxPerTicket: 100_000_000n, maxTickets: 20, asset: 'CCD' } });
      const event = (await agent.events())[0];
      return { claimedAgent: `#${agent.opts.agentId}`, baselineAgent: agent.opts.agentId, ...(await expectRefusal(() => agent.buy({ eventId: event.id, section: 'L1', quantity: 1 }), 'box office')) };
    },
  },
  {
    id: 'over-cap',
    title: 'Buying past the per-fan cap',
    story: 'An agent whose owner already holds tickets tries to buy more than four for one match.',
    run: async (ctx) => {
      const { agent } = makeAgent(ctx, 'mikkel-agent', ctx.onStep, { mandate: { maxPerTicket: 100_000_000n, maxTickets: 20, asset: 'CCD' } });
      const event = (await agent.events())[0];
      const held = agent.state.tickets.filter((t) => t.eventId === event.id && t.status === 'active').length;
      const quantity = Math.min(4, Math.max(1, event.perFanCap - held + 1));
      return { claimedAgent: `#${agent.opts.agentId}`, baselineAgent: agent.opts.agentId, ...(await expectRefusal(() => agent.buy({ eventId: event.id, section: 'S4', quantity }), 'box office')) };
    },
  },
  {
    id: 'above-face',
    title: 'Reselling above face value',
    story: 'An agent lists a ticket for ten times what it cost.',
    run: async (ctx) => {
      const { agent } = makeAgent(ctx, 'mikkel-agent', ctx.onStep);
      const t = agent.state.tickets.find((x) => x.status === 'active');
      if (!t) throw new Error('needs a ticket to resell');
      const face = BigInt((t.credential.values.faceValue as { $u64?: string })?.$u64 ?? String(t.credential.values.faceValue));
      return { claimedAgent: `#${agent.opts.agentId}`, baselineAgent: agent.opts.agentId, ...(await expectRefusal(() => agent.listForResale(t.key.public, face * 10n), 'box office')) };
    },
  },
  {
    id: 'screenshot-pass',
    title: 'Screenshot of a gate pass',
    story: 'Someone forwards a screenshot of a valid pass taken a minute earlier.',
    run: async (ctx) => {
      const { agent } = makeAgent(ctx, 'mikkel-agent', ctx.onStep);
      const t = agent.state.tickets.find((x) => x.status === 'active');
      if (!t) throw new Error('needs a ticket');
      const pass = await agent.gatePass(t.key.public, 'G2', new Date(Date.now() - 60_000));
      const r = await scan(ctx.boxOfficeUrl, pass);
      return { claimedAgent: `#${agent.opts.agentId}`, baselineAgent: null, baselineNote: 'a static barcode or screenshot scans fine', refused: !r.ok, by: 'gate', code: r.reason, detail: r.detail, receipt: r.receipt };
    },
  },
  {
    id: 'resold-ticket',
    title: 'Using a ticket after reselling it',
    story: 'A fan resells a seat at face value, then tries to walk in with the old copy.',
    run: async (ctx) => {
      const { agent } = makeAgent(ctx, 'mikkel-agent', ctx.onStep);
      const sold = agent.state.tickets.find((x) => x.status === 'sold' || x.status === 'listed');
      if (!sold) throw new Error('needs a resold ticket (run the resale demo first)');
      const pass = await agent.gatePass(sold.key.public, 'G3');
      const r = await scan(ctx.boxOfficeUrl, pass);
      return { claimedAgent: `#${agent.opts.agentId}`, baselineAgent: null, baselineNote: 'a copied ticket file would still look valid', refused: !r.ok, by: 'gate', code: r.reason, detail: r.detail, receipt: r.receipt };
    },
  },
  {
    id: 'fake-box-office',
    title: 'Fake box office',
    story: 'A look-alike ticket site run by a private person (not a verified business) asks the fan’s agent to pay.',
    run: async (ctx) => {
      const { agent } = makeAgent(ctx, 'mikkel-agent', ctx.onStep, { boxOfficeUrl: ctx.fakeBoxOfficeUrl });
      const r = await agent.checkBoxOffice();
      return {
        claimedAgent: `#${r.agentId}`, baselineAgent: r.agentId, refused: !r.ok, by: 'fan agent', code: r.ok ? undefined : 'owner.kind',
        detail: r.ok ? 'agent would have paid' : r.checks.filter((c) => !c.ok).map((c) => `${c.check}: ${c.detail}`).join('; '),
      };
    },
  },
];

/**
 * The badge-only baseline: what Concordium's hosted badge check says about the agent an attack claims to be.
 * A verdict is cached for five minutes. A failed check (the service or the node behind it rate-limited or down)
 * is not a verdict: it is retried with backoff, never cached, and if it still fails the last real verdict for
 * that token stands in for it, so an outage upstream cannot change the scoreboard.
 */
const badgeCache = new Map<string, { at: number; ok: boolean; why: string }>();

const issueText = (i: unknown) => (typeof i === 'string' ? i : String((i as { message?: string }).message ?? JSON.stringify(i)));
const UPSTREAM_FAILURE = /429|rate.?limit|too many requests|resource.?exhausted|unavailable|timed? ?out|deadline|ECONN|ETIMEDOUT|socket|status code 5\d\d|internal error/i;

function inconclusive(v: Awaited<ReturnType<typeof hostedBadgeCheck>>): boolean {
  if (v.ok) return false;
  if (v.status !== 200 || (v as { error?: string }).error) return true;
  return (v.issues ?? []).some((i) => UPSTREAM_FAILURE.test(issueText(i)));
}

export async function baselineFor(tokenId: string | null, note?: string): Promise<{ lets_through: boolean; why: string }> {
  if (!tokenId) return { lets_through: true, why: note ?? 'badge check does not cover this' };
  const hit = badgeCache.get(tokenId);
  if (hit && Date.now() - hit.at < 300_000) return { lets_through: hit.ok, why: hit.why };
  for (const wait of [0, 3000, 8000]) {
    if (wait) await new Promise((r) => setTimeout(r, wait));
    const v = await hostedBadgeCheck(tokenId).catch(() => null);
    if (!v || inconclusive(v)) continue;
    const why = v.ok ? `badge #${tokenId} is valid` : `badge check fails${v.issues?.length ? `: ${v.issues.map(issueText).join('; ')}` : ''}`;
    badgeCache.set(tokenId, { at: Date.now(), ok: v.ok, why });
    return { lets_through: v.ok, why };
  }
  if (hit) return { lets_through: hit.ok, why: hit.why };
  throw new Error('badge check unavailable');
}

export async function runAttack(def: AttackDef, ctx: AttackContext): Promise<AttackResult> {
  const started = Date.now();
  let out: Awaited<ReturnType<AttackDef['run']>>;
  try {
    out = await def.run(ctx);
  } catch (e) {
    out = { claimedAgent: '?', baselineAgent: null, ...refusalOf(e, 'none'), refused: false, detail: `could not run: ${(e as Error).message}` };
  }
  const baseline = await baselineFor(out.baselineAgent, out.baselineNote).catch(() => ({ lets_through: true, why: 'badge check unavailable right now; a badge-only integration would have to guess', unavailable: true }));
  const { baselineAgent: _b, baselineNote: _n, ...rest } = out;
  return { id: def.id, title: def.title, ...rest, baseline, ms: Date.now() - started };
}

export type { Check };
export { newKeyPair };
