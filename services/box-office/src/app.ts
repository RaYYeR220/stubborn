/**
 * The box office over HTTP. Read endpoints are public; anything an agent asks for is signed with its agent key,
 * and the checkout is an x402 paywall that will not settle until the buying agent has passed every check.
 */
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { cors } from 'hono/cors';
import { paywall, type X402Env, type PaidRequest } from '@stubborn/x402-ccd';
import {
  acceptedChallenges, capacity, checkRequestSignature, merkleProof, parseAnchor, passWindow, PASS_WINDOW_SECONDS, sectionOf,
  type EventInfo, type EventView, type Check,
} from '@stubborn/core';
import { STUBBORN_REGISTRIES } from '@stubborn/chain/credentials';
import { explorer, readRegisteredData, TESTNET } from '@stubborn/chain';
import { BadRequest, Office, RefusedError, type QuoteRecord } from './office.ts';
import { bodyLimit } from 'hono/body-limit';
import { RegistryAgents } from './agents.ts';

type Agent = { agentId: string; key: string };
type Env = X402Env & { Variables: { agent: Agent; quote: QuoteRecord } };

export interface AppOptions {
  facilitatorUrl: string;
  publicUrl: string;
  boxOfficeBadge: string;
}

const json = (v: unknown) => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x)));

export function createApp(office: Office, opts: AppOptions) {
  const app = new Hono<Env>();
  app.use('*', cors({ origin: '*', exposeHeaders: ['PAYMENT-REQUIRED', 'PAYMENT-RESPONSE'] }));
  app.onError((err, c) => {
    if (err instanceof RefusedError) {
      return c.json({ error: 'refused', refusal: err.decision.refusal, checks: err.decision.checks, receipt: err.receipt }, 403);
    }
    if (err instanceof BadRequest) return c.json({ error: 'bad_request', message: err.message }, 400);
    if (err instanceof SyntaxError) return c.json({ error: 'bad_request', message: 'malformed JSON' }, 400);
    // Anything else is ours; the detail goes to the log, not to the caller.
    console.error(JSON.stringify({ level: 'error', path: c.req.path, message: err.message }));
    return c.json({ error: 'internal_error', message: 'something went wrong on our side' }, 500);
  });
  app.use('/api/*', bodyLimit({ maxSize: 64 * 1024, onError: (c) => c.json({ error: 'bad_request', message: 'request body too large' }, 413) }));
  app.use('/a2a', bodyLimit({ maxSize: 16 * 1024, onError: (c) => c.json({ error: 'bad_request', message: 'request body too large' }, 413) }));

  /** Requires a valid agent signature over method, path and body. */
  const signed: MiddlewareHandler<Env> = async (c, next) => {
    const body = c.req.method === 'GET' ? '' : await c.req.text();
    const check = checkRequestSignature({ method: c.req.method, path: c.req.path, body, headers: (n) => c.req.header(n) });
    if (!check.ok) return c.json({ error: 'unsigned', message: check.reason }, 401);
    c.set('agent', { agentId: check.agentId, key: check.key });
    await next();
  };

  /**
   * For anything that changes state: the signing key must be the agent's CIS-8-bound key and the agent Active,
   * read from the registry (cached for a minute per agent and key). Refusals are recorded, at most one per key
   * per ten minutes so a flood of junk keys cannot flood the record.
   */
  const bindings = new Map<string, { at: number; ok: boolean; check?: { code: string; ok: boolean; detail: string }; owner: string | null }>();
  const refusedKeys = new Map<string, { at: number; receipt: string }>();
  const bound: MiddlewareHandler<Env> = async (c, next) => {
    const { agentId, key } = c.get('agent');
    const id = `${agentId}:${key}`;
    let hit = bindings.get(id);
    if (!hit || Date.now() - hit.at > 60_000) {
      const facts = await office.cfg.agents.facts(agentId, { requestKey: key });
      const bad = facts.checks.find((x) => ['agent.registered', 'agent.active', 'agent.keyBinding'].includes(x.code) && !x.ok);
      hit = { at: Date.now(), ok: !bad, check: bad, owner: facts.ownerAccount };
      bindings.set(id, hit);
      if (bindings.size > 5000) bindings.clear();
    }
    if (!hit.ok) {
      let rec = refusedKeys.get(id);
      if (!rec || Date.now() - rec.at > 600_000) {
        const receipt = office.receipt({ kind: 'refusal', eventId: 'request', agent: { tokenId: agentId, owner: hit.owner, key }, checks: [hit.check!] });
        rec = { at: Date.now(), receipt };
        refusedKeys.set(id, rec);
        if (refusedKeys.size > 5000) refusedKeys.clear();
      }
      return c.json({ error: 'refused', refusal: hit.check, checks: [hit.check], receipt: rec.receipt }, 403);
    }
    await next();
  };

  app.get('/health', (c) => c.json({ ok: true, network: TESTNET.caip2 }));

  // ---------------------------------------------------------------- public reads
  app.get('/api/box-office', (c) =>
    c.json(json({
      agentId: office.cfg.boxOffice.agentId,
      badge: opts.boxOfficeBadge,
      wallet: office.cfg.boxOffice.wallet,
      registries: STUBBORN_REGISTRIES,
      issuerPublicKey: office.cfg.issuerKey.public,
      receiptKey: office.cfg.receiptKey.public,
      homeCountries: office.cfg.homeCountries,
      network: TESTNET.caip2,
      explorer: { registry: explorer.instance(12802), verifiedFan: explorer.instance(STUBBORN_REGISTRIES.verifiedFan.index), ticket: explorer.instance(STUBBORN_REGISTRIES.ticket.index) },
    })),
  );

  app.get('/api/events', (c) => c.json({ events: office.cfg.events.map((e) => eventView(office, e)) }));
  app.get('/api/events/:id', (c) => c.json(eventView(office, office.event(c.req.param('id')))));
  app.get('/api/events/:id/seats', (c) => {
    const e = office.event(c.req.param('id'));
    const seats = office.cfg.db.seatMap(e.id).filter((s) => s.status !== 'free').map((s) => [s.section, s.row, s.seat, s.status]);
    return c.json({ eventId: e.id, capacity: capacity(e), taken: seats });
  });

  let statsCache: { at: number; v: unknown } | null = null;
  app.get('/api/stats', (c) => {
    if (!statsCache || Date.now() - statsCache.at > 5000) statsCache = { at: Date.now(), v: office.cfg.db.stats() };
    return c.json(statsCache.v as object);
  });

  app.get('/api/receipts', (c) => {
    const limit = Math.min(Number(c.req.query('limit') ?? 50), 200);
    return c.json({ receipts: office.cfg.db.receipts({ after: Number(c.req.query('after') ?? 0), limit, kind: c.req.query('kind'), eventId: c.req.query('eventId') }) });
  });
  app.get('/api/receipts/:hash', (c) => {
    const r = office.cfg.db.receiptByHash(c.req.param('hash'));
    if (!r) return c.json({ error: 'not_found' }, 404);
    let anchor = null;
    if (r.anchor_id) {
      const a = office.cfg.db.anchor(r.anchor_id);
      const hashes = office.cfg.db.batchHashes(r.anchor_id);
      anchor = a && { ...a, proof: merkleProof(hashes, hashes.indexOf(r.hash)), explorer: a.tx ? explorer.tx(a.tx) : null };
    }
    return c.json({ receipt: r, anchor, receiptKey: office.cfg.receiptKey.public });
  });
  /** The anchor as the chain recorded it (read from the RegisterData transaction itself, not from our database). */
  app.get('/api/anchors/:id/chain', async (c) => {
    const a = office.cfg.db.anchor(Number(c.req.param('id')));
    if (!a?.tx) return c.json({ error: 'not_anchored' }, 404);
    const onChain = await readRegisteredData(a.tx);
    return c.json({ tx: a.tx, explorer: explorer.tx(a.tx), onChain, parsed: onChain ? parseAnchor(onChain.data) : null });
  });
  app.get('/api/anchors', (c) => c.json({ anchors: office.cfg.db.anchors().map((a) => ({ ...a, explorer: a.tx ? explorer.tx(a.tx) : null })) }));

  app.get('/api/resale/listings', (c) => c.json({ listings: office.cfg.db.openListings(c.req.query('eventId')) }));

  /** Anyone can run the box office's registry checks on any agent. */
  app.get('/api/agents/:tokenId/check', async (c) => {
    const agents = office.cfg.agents as RegistryAgents;
    const facts = await agents.facts(c.req.param('tokenId'), { requestKey: c.req.query('key') ?? '' });
    return c.json(json(facts));
  });

  // ---------------------------------------------------------------- A2A
  /** A2A (JSON-RPC, `message/send`): what is on sale, the rules, and how to buy. Buying itself goes through x402. */
  app.post('/a2a', async (c) => {
    const rpc = await c.req.json<{ jsonrpc: string; id: unknown; method: string }>().catch(() => null);
    if (!rpc || rpc.jsonrpc !== '2.0') return c.json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'invalid request' } });
    if (rpc.method !== 'message/send') return c.json({ jsonrpc: '2.0', id: rpc.id, error: { code: -32601, message: `method not found: ${rpc.method}` } });
    const events = office.cfg.events.map((e) => eventView(office, e));
    const lines = events.map((e) => `${e.title}, ${e.venue}, ${e.startsAt.slice(0, 16).replace('T', ' ')} UTC: ${e.sections.reduce((n, s) => n + s.free, 0)} seats left.`);
    const text = [
      ...lines,
      'Home end: residents of Denmark only. Blue Line Lounge: 18+. Up to 4 tickets per fan, sold and resold at face value only.',
      `To buy: POST ${opts.publicUrl}/api/quotes (signed with your CIS-8 agent key), then pay ${opts.publicUrl}/api/quotes/<id>/checkout over x402 with a Verified Fan proof in the concordium-credential-proof extension.`,
    ].join('\n');
    return c.json({ jsonrpc: '2.0', id: rpc.id, result: { kind: 'message', role: 'agent', messageId: crypto.randomUUID(), parts: [{ kind: 'text', text }, { kind: 'data', data: json({ events }) }] } });
  });

  // ---------------------------------------------------------------- enrolment
  app.post('/api/enroll/challenge', signed, (c) => {
    const a = c.get('agent');
    return c.json(office.enrollChallenge(a.agentId, a.key));
  });
  app.post('/api/enroll', signed, async (c) => {
    const a = c.get('agent');
    const body = await c.req.json<{ challengeId: string; fanHolderKey: string; presentation: unknown }>();
    return c.json(json(await office.enroll({ agentId: a.agentId, requestKey: a.key, ...body })));
  });

  // ---------------------------------------------------------------- buying
  app.post('/api/quotes', signed, bound, async (c) => {
    const a = c.get('agent');
    const body = await c.req.json<{ eventId: string; section: string; quantity: number; ticketKeys: string[] }>();
    return c.json(office.quote({ agentId: a.agentId, requestKey: a.key, ...body }));
  });

  const loadQuote: MiddlewareHandler<Env> = async (c, next) => {
    const q = office.peekQuote(c.req.param('id') ?? '');
    if (!q) return c.json({ error: 'quote_expired', message: 'quote unknown, used or expired: ask for a new one' }, 410);
    if (q.agentId !== c.get('agent').agentId || q.requestKey !== c.get('agent').key) return c.json({ error: 'forbidden', message: 'this quote belongs to another agent' }, 403);
    c.set('quote', q);
    await next();
  };

  const lastDecision = new Map<string, { checks: Check[]; owner: string | null; fanId: string; proof?: ReturnType<Office['proofRecord']> }>();

  app.post(
    '/api/quotes/:id/checkout',
    signed,
    loadQuote,
    paywall({
      facilitatorUrl: opts.facilitatorUrl,
      network: TESTNET.caip2 as `${string}:${string}`,
      payTo: (c: Context) => (c as Context<Env>).get('quote').payTo,
      price: (c: Context) => {
        const q = (c as Context<Env>).get('quote');
        return { amount: q.amount, asset: office.event(q.eventId).asset.id };
      },
      description: 'Match tickets for a verified fan',
      resourceUrl: (c) => `${opts.publicUrl}${c.req.path}`,
      identity: {
        verifyTimeoutMs: 45_000,
        requirement: (c: Context) => {
          const q = (c as Context<Env>).get('quote');
          const need = office.requiredFanStatements(q);
          return {
            statements: { credential: 'StubbornVerifiedFan', reveal: need.reveal, adult: need.adult, homeFan: need.homeFan },
            registries: [{ index: need.registry.index.toString(), subindex: need.registry.subindex.toString() }],
          };
        },
        verify: async (presentation, challenge, ctx) => {
          const qid = new URL(ctx.resource).pathname.split('/')[3];
          const q = office.peekQuote(qid);
          if (!q) return { ok: false, reason: JSON.stringify({ refusal: { code: 'sale.open', ok: false, detail: 'quote expired' } }) };
          let checked;
          try {
            checked = await office.decideCheckout(q, { requestKey: q.requestKey, payer: ctx.payer, presentation, challenge });
          } catch (e) {
            if (e instanceof BadRequest) return { ok: false, reason: JSON.stringify({ refusal: { code: 'sale.open', ok: false, detail: e.message } }) };
            throw e;
          }
          const { decision, fan, registry, baseline, proof } = checked;
          if (!decision.ok) {
            const receipt = office.refuse(q, decision, { requestKey: q.requestKey, owner: registry.ownerAccount, proof });
            return { ok: false, reason: JSON.stringify({ refusal: decision.refusal, checks: decision.checks, baseline: { ok: baseline.ok }, receipt }) };
          }
          lastDecision.set(q.id, { checks: decision.checks, owner: registry.ownerAccount, fanId: fan.fanId!, proof });
          return { ok: true, claims: { fanId: fan.fanId, checks: decision.checks, baseline: { ok: baseline.ok } } };
        },
      },
    }) as unknown as MiddlewareHandler<Env>,
    async (c) => {
      const q = c.get('quote');
      const paid = c.get('x402') as PaidRequest;
      const d = lastDecision.get(q.id);
      lastDecision.delete(q.id);
      const payment = { tx: paid.transaction, payer: paid.payer, payTo: paid.payTo, amount: paid.amount, asset: paid.asset };
      let out;
      try {
        out = await office.fulfil(q, { requestKey: q.requestKey, owner: d?.owner ?? null, fanId: d?.fanId ?? '', payment, checks: d?.checks ?? [], proof: d?.proof });
      } catch (e) {
        console.error(JSON.stringify({ level: 'error', msg: 'delivery failed after settlement; refunding', quote: q.id, error: (e as Error).message }));
        const r = await office.refund(q, { requestKey: q.requestKey, owner: d?.owner ?? null, payment, error: (e as Error).message });
        return c.json({ error: 'refunded', message: 'the box office could not deliver after payment and returned the money', refundTx: r.refundTx, refundExplorer: r.refundTx ? explorer.tx(r.refundTx) : null, receipt: r.receipt, payment: { ...payment, explorer: explorer.tx(payment.tx) } }, 500);
      }
      return c.json(json({ ...out, payment: { tx: paid.transaction, payer: paid.payer, payTo: paid.payTo, amount: paid.amount, asset: paid.asset, explorer: explorer.tx(paid.transaction) }, checks: d?.checks ?? [] }));
    },
  );

  // ---------------------------------------------------------------- resale
  app.post('/api/resale/challenge', signed, bound, async (c) => {
    const a = c.get('agent');
    const { holderKey } = await c.req.json<{ holderKey: string }>();
    return c.json(office.listingChallenge(a.agentId, a.key, holderKey));
  });
  app.post('/api/resale/listings', signed, bound, async (c) => {
    const a = c.get('agent');
    const body = await c.req.json<{ challengeId: string; price: string; presentation: unknown }>();
    return c.json(json(await office.createListing({ agentId: a.agentId, requestKey: a.key, ...body })));
  });
  app.post('/api/resale/listings/:id/quote', signed, bound, async (c) => {
    const a = c.get('agent');
    const { ticketKey } = await c.req.json<{ ticketKey: string }>();
    return c.json(office.resaleQuote({ agentId: a.agentId, requestKey: a.key, listingId: c.req.param('id'), ticketKey }));
  });

  // ---------------------------------------------------------------- tickets an agent holds
  app.get('/api/me/tickets', signed, bound, (c) => c.json({ tickets: office.cfg.db.ticketsOfAgent(c.get('agent').agentId) }));

  // ---------------------------------------------------------------- gate
  app.get('/api/gate/:gateId/challenge', (c) => {
    const eventId = c.req.query('eventId') ?? office.cfg.events[0].id;
    const now = new Date();
    const [challenge] = acceptedChallenges(eventId, c.req.param('gateId'), now);
    const window = passWindow(now);
    return c.json({ eventId, gateId: c.req.param('gateId'), challenge, window, windowSeconds: PASS_WINDOW_SECONDS, expiresAt: new Date((window + 1) * PASS_WINDOW_SECONDS * 1000).toISOString() });
  });
  app.post('/api/gate/:gateId/scan', async (c) => {
    const { eventId, presentation } = await c.req.json<{ eventId: string; presentation: unknown }>();
    return c.json(await office.scan({ gateId: c.req.param('gateId'), eventId, presentation }));
  });

  return app;
}

function eventView(office: Office, e: EventInfo): EventView {
  const avail = new Map(office.cfg.db.availability(e.id).map((a) => [a.section, a]));
  return {
    id: e.id, title: e.title, home: e.home, away: e.away, venue: e.venue, startsAt: e.startsAt, presaleUntil: e.presaleUntil,
    asset: e.asset, perFanCap: e.perFanCap,
    sections: e.sections.map((s) => {
      const a = avail.get(s.id);
      return {
        id: s.id, name: s.name, zone: s.zone, tier: s.tier, faceValue: s.faceValue.toString(), rows: s.rows, seatsPerRow: s.seatsPerRow, arc: s.arc,
        free: Number(a?.free ?? s.rows * s.seatsPerRow), held: Number(a?.held ?? 0), sold: Number(a?.sold ?? 0),
      };
    }),
  };
}

export { sectionOf };
