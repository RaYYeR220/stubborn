/**
 * The fans' agents over HTTP, for the web app and for anyone who wants to drive them: run an agent (enrol, buy,
 * resell, chat in plain language), watch every step stream in, open a gate pass, or fire one of the attacks at the
 * live box office and see it refused, next to what a badge-only gate would have done.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Hono, type Context } from 'hono';
import { cors } from 'hono/cors';
import { streamSSE } from 'hono/streaming';
import type { Step } from '@stubborn/agent-kit';
import { explorer } from '@stubborn/chain';
import { loadAgentSecrets } from '@stubborn/registry';
import { PERSONAS, exclusive, makeAgent, personaInfo, type AgentContext } from './personas.ts';
import { ATTACKS, runAttack, type AttackResult } from './attacks.ts';
import { runChat } from './llm.ts';
import { TOOLS, runTool, toJson } from './tools.ts';
import { mountMcp } from './mcp.ts';

export interface AgentAppOptions extends AgentContext {
  publicUrl: string;
  adminToken?: string;
  /** Actions per client per window (each action can move test funds and costs the sponsor a fee). */
  rateLimit: { max: number; windowMs: number };
}

const json = (v: unknown) => JSON.parse(toJson(v));

function sameSecret(a: string, b: string): boolean {
  const x = createHash('sha256').update(a).digest();
  const y = createHash('sha256').update(b).digest();
  return timingSafeEqual(x, y);
}

export function createAgentApp(opts: AgentAppOptions) {
  const app = new Hono();
  app.use('*', cors({ origin: '*' }));
  const ctx: AgentContext = { boxOfficeUrl: opts.boxOfficeUrl, stateDir: opts.stateDir };
  const scoreboardFile = join(opts.stateDir, '..', 'scoreboard.json');
  const scoreboard = new Map<string, AttackResult>();
  try {
    for (const r of JSON.parse(readFileSync(scoreboardFile, 'utf8')) as AttackResult[]) scoreboard.set(r.id, r);
  } catch {
    // no earlier runs
  }
  const record = (r: AttackResult) => {
    // A run whose attack could not execute, or whose badge baseline was unavailable upstream, does not
    // overwrite a complete earlier row: the board reflects what was measured, not an outage.
    const prev = scoreboard.get(r.id);
    if (prev && (r.detail?.startsWith('could not run') || r.baseline.unavailable)) {
      if (r.baseline.unavailable && !r.detail?.startsWith('could not run')) scoreboard.set(r.id, { ...r, baseline: prev.baseline, at: new Date().toISOString() } as AttackResult);
      return;
    }
    scoreboard.set(r.id, { ...r, at: new Date().toISOString() } as AttackResult);
    try {
      mkdirSync(dirname(scoreboardFile), { recursive: true });
      writeFileSync(scoreboardFile, toJson([...scoreboard.values()]));
    } catch (e) {
      console.error(JSON.stringify({ level: 'error', msg: 'could not save scoreboard', error: (e as Error).message }));
    }
  };

  /**
   * Per-client limits. The service listens on localhost behind the reverse proxy, which sets X-Forwarded-For to
   * the address it saw; the rightmost entry is the one it added, so a client cannot choose its own bucket.
   */
  const hits = new Map<string, number[]>();
  const clientOf = (c: { req: { header: (n: string) => string | undefined } }) =>
    c.req.header('x-forwarded-for')?.split(',').map((x) => x.trim()).filter(Boolean).pop() ?? 'direct';
  const limitedIn = (bucket: string, max: number) => (c: { req: { header: (n: string) => string | undefined } }) => {
    const key = `${bucket}:${clientOf(c)}`;
    const now = Date.now();
    const recent = (hits.get(key) ?? []).filter((t) => now - t < opts.rateLimit.windowMs);
    if (recent.length >= max) return true;
    recent.push(now);
    hits.set(key, recent);
    return false;
  };
  const limited = limitedIn('runs', opts.rateLimit.max);
  const passLimited = limitedIn('pass', opts.rateLimit.max * 8);
  const mcpLimited = limitedIn('mcp', opts.rateLimit.max * 4);
  setInterval(() => {
    const now = Date.now();
    for (const [k, v] of hits) if (v.every((t) => now - t >= opts.rateLimit.windowMs)) hits.delete(k);
  }, 60_000).unref();

  /** Streams an agent run as server-sent events: one `step` per action, then `done` or `failed`. */
  const run = (c: Context, key: string, fn: (onStep: (s: Step) => void) => Promise<unknown>) => {
    if (limited(c)) return c.json({ error: 'rate_limited', message: 'too many runs from this address; try again in a few minutes' }, 429);
    return streamSSE(c, async (stream) => {
      const onStep = (s: Step) => void stream.writeSSE({ event: 'step', data: toJson(s) });
      await stream.writeSSE({ event: 'queued', data: toJson({ key }) });
      try {
        const out = await exclusive(key, () => fn(onStep));
        await stream.writeSSE({ event: 'done', data: toJson(out ?? {}) });
      } catch (e) {
        const err = e as Error & { refusal?: unknown; checks?: unknown; receipt?: string };
        await stream.writeSSE({ event: 'failed', data: toJson({ message: err.message, refusal: err.refusal, checks: err.checks, receipt: err.receipt }) });
      }
    });
  };

  app.get('/health', (c) => c.json({ ok: true }));

  app.get('/api/personas', (c) =>
    c.json(json(PERSONAS.map((p) => {
      const s = loadAgentSecrets(p.slug);
      const { agent } = makeAgent(ctx, p.slug);
      const st = agent.state;
      return {
        slug: p.slug, label: p.label, owner: p.owner, mandate: p.mandate, agentId: s.tokenId, badge: s.badge, wallet: s.wallet?.address,
        walletExplorer: s.wallet ? explorer.account(s.wallet.address) : null, card: s.card?.url,
        fan: st.fan ? { fanId: st.fan.fanId, adult: st.fan.adult, homeFan: st.fan.homeFan, credentialTx: st.fan.credential.txHash, enrolledAt: st.fan.enrolledAt, revokedAt: st.fan.revokedAt ?? null, revokeTx: st.fan.revokeTx ?? null } : null,
        tickets: st.tickets.map((t) => ({ eventId: t.eventId, seat: t.seat, status: t.status, ticketKey: t.key.public, paymentTx: t.paymentTx, credentialTx: t.credential.txHash })),
      };
    }))),
  );

  app.post('/api/personas/:slug/enroll', (c) => {
    const slug = c.req.param('slug');
    personaInfo(slug);
    return run(c, slug, (onStep) => {
      const { agent, owner } = makeAgent(ctx, slug, onStep);
      return agent.enroll(owner);
    });
  });

  app.post('/api/personas/:slug/revoke', (c) => {
    const slug = c.req.param('slug');
    personaInfo(slug);
    return run(c, slug, (onStep) => makeAgent(ctx, slug, onStep).agent.revokeFan());
  });

  app.post('/api/personas/:slug/buy', async (c) => {
    const slug = c.req.param('slug');
    personaInfo(slug);
    const body = await c.req.json<{ eventId: string; section: string; quantity: number }>();
    return run(c, slug, (onStep) => makeAgent(ctx, slug, onStep).agent.buy(body));
  });

  app.post('/api/personas/:slug/resell', async (c) => {
    const slug = c.req.param('slug');
    const body = await c.req.json<{ ticketKey: string; price?: string }>();
    return run(c, slug, async (onStep) => runTool(TOOLS.find((t) => t.name === 'resell_ticket')!, makeAgent(ctx, slug, onStep).agent, body, ctx));
  });

  app.post('/api/personas/:slug/buy-resale', async (c) => {
    const slug = c.req.param('slug');
    const body = await c.req.json<{ listingId: string }>();
    return run(c, slug, (onStep) => makeAgent(ctx, slug, onStep).agent.buyResale(body.listingId));
  });

  app.post('/api/personas/:slug/chat', async (c) => {
    const slug = c.req.param('slug');
    const info = personaInfo(slug);
    const { message } = await c.req.json<{ message: string }>();
    if (!message || message.length > 500) return c.json({ error: 'bad_request', message: 'message must be 1–500 characters' }, 400);
    return run(c, slug, (onStep) => runChat({ agent: makeAgent(ctx, slug, onStep).agent, info, message, boxOfficeUrl: opts.boxOfficeUrl, onStep }));
  });

  /** A fresh gate pass for the current window (the phone asks for a new one every few seconds). */
  app.get('/api/personas/:slug/pass', async (c) => {
    if (passLimited(c)) return c.json({ error: 'rate_limited' }, 429);
    const slug = c.req.param('slug');
    const { agent } = makeAgent(ctx, slug);
    const ticketKey = c.req.query('ticketKey') ?? agent.state.tickets.find((t) => t.status === 'active')?.key.public;
    if (!ticketKey) return c.json({ error: 'no_ticket' }, 404);
    const ago = Math.min(Math.max(Number(c.req.query('ago') ?? 0), 0), 3600);
    return c.json(await agent.gatePass(ticketKey, c.req.query('gateId') ?? 'G1', new Date(Date.now() - ago * 1000)));
  });

  // ---------------------------------------------------------------- A2A
  /**
   * A2A (JSON-RPC, `message/send`): another agent talks to a fan's agent in plain words. The reply is the agent's
   * own answer after it has acted, with the same checks and limits as every other path.
   */
  app.post('/api/a2a/:slug', async (c) => {
    const slug = c.req.param('slug');
    const rpc = await c.req.json<{ jsonrpc: string; id: unknown; method: string; params?: { message?: { parts?: { kind?: string; text?: string }[]; messageId?: string } } }>().catch(() => null);
    const reply = (result: unknown) => c.json({ jsonrpc: '2.0', id: rpc?.id ?? null, result });
    const fail = (code: number, message: string) => c.json({ jsonrpc: '2.0', id: rpc?.id ?? null, error: { code, message } });
    if (!rpc || rpc.jsonrpc !== '2.0') return fail(-32600, 'invalid request');
    if (rpc.method !== 'message/send') return fail(-32601, `method not found: ${rpc.method}`);
    let info;
    try {
      info = personaInfo(slug);
    } catch {
      return fail(-32602, 'unknown agent');
    }
    const text = (rpc.params?.message?.parts ?? []).filter((p) => (p.kind ?? 'text') === 'text').map((p) => p.text ?? '').join('\n').trim();
    if (!text || text.length > 500) return fail(-32602, 'send one text part of 1–500 characters');
    if (limited(c)) return fail(-32000, 'rate limited');
    const steps: Step[] = [];
    try {
      const out = await exclusive(slug, () => runChat({ agent: makeAgent(ctx, slug, (s) => steps.push(s)).agent, info, message: text, boxOfficeUrl: opts.boxOfficeUrl, onStep: (s) => steps.push(s) }));
      return reply({
        kind: 'message', role: 'agent', messageId: crypto.randomUUID(),
        parts: [{ kind: 'text', text: out.reply }, { kind: 'data', data: json({ steps: steps.filter((s) => s.kind !== 'info').map((s) => ({ title: s.title, ok: s.ok, link: s.link })) }) }],
      });
    } catch (e) {
      return fail(-32000, (e as Error).message);
    }
  });

  // ---------------------------------------------------------------- attacks
  app.get('/api/attacks', (c) => c.json({ attacks: ATTACKS.map((a) => ({ id: a.id, title: a.title, story: a.story, last: scoreboard.get(a.id) ?? null })) }));

  app.post('/api/attacks/:id', (c) => {
    const def = ATTACKS.find((a) => a.id === c.req.param('id'));
    if (!def) return c.json({ error: 'not_found' }, 404);
    return run(c, `attack:${def.id}`, async (onStep) => {
      const r = await runAttack(def, { ...ctx, onStep, fakeBoxOfficeUrl: `${opts.publicUrl}/fake-box-office` });
      record(r);
      return r;
    });
  });

  app.get('/api/scoreboard', (c) => {
    const rows = ATTACKS.map((a) => scoreboard.get(a.id)).filter((x): x is AttackResult => !!x);
    return c.json({
      attacks: rows,
      stubborn: { refused: rows.filter((r) => r.refused).length, of: rows.length },
      badgeOnly: { letThrough: rows.filter((r) => r.baseline.lets_through).length, of: rows.length },
    });
  });

  app.post('/api/scoreboard/run', async (c) => {
    if (!opts.adminToken || !sameSecret(c.req.header('authorization') ?? '', `Bearer ${opts.adminToken}`)) return c.json({ error: 'forbidden' }, 403);
    const results: AttackResult[] = [];
    for (const def of ATTACKS) {
      const r = await exclusive(`attack:${def.id}`, () => runAttack(def, { ...ctx, onStep: () => undefined, fakeBoxOfficeUrl: `${opts.publicUrl}/fake-box-office` }));
      record(r);
      results.push(r);
    }
    return c.json(json({ results }));
  });

  /** A look-alike box office run by a private person, for the fake-box-office attack. */
  app.get('/fake-box-office/api/box-office', (c) => {
    const s = loadAgentSecrets('sofie-agent');
    return c.json({ agentId: s.tokenId, badge: s.badge, wallet: s.wallet?.address });
  });

  mountMcp(app, ctx, (c) => mcpLimited(c));
  return { app, scoreboard };
}
