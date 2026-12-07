/**
 * What a fan's agent can do, as tools. The same definitions back the language-model loop and the MCP server, so
 * any MCP-capable agent a fan already runs can act through Stubborn with the same limits.
 */
import { formatMinor } from '@stubborn/core';
import { RefusalError, MandateError, type FanAgent } from '@stubborn/agent-kit';

export interface ToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  run: (agent: FanAgent, args: Record<string, unknown>, ctx: { boxOfficeUrl: string }) => Promise<unknown>;
}

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });

export const TOOLS: ToolDef[] = [
  {
    name: 'list_matches',
    description: 'Upcoming matches at the box office with every section: zone, entry rule, face value per ticket and seats left.',
    parameters: obj({}),
    run: async (agent) => {
      const events = await agent.events();
      return events.map((e) => ({
        eventId: e.id, title: e.title, venue: e.venue, startsAt: e.startsAt, currency: e.asset.symbol, perFanCap: e.perFanCap,
        sections: e.sections.map((s) => ({
          section: s.id, name: s.name, zone: s.zone,
          rule: s.zone === 'home' ? 'home-country residents only' : s.zone === 'lounge18' ? '18+ only' : 'any verified fan',
          faceValue: formatMinor(BigInt(s.faceValue), e.asset), seatsLeft: s.free,
        })),
      }));
    },
  },
  {
    name: 'check_box_office',
    description: 'Verify the box office before paying it: registered agent, owned by a verified business, paid into its registered wallet.',
    parameters: obj({}),
    run: async (agent) => {
      const r = await agent.checkBoxOffice();
      return { ok: r.ok, agentId: r.agentId, wallet: r.wallet, failed: r.checks.filter((c) => !c.ok) };
    },
  },
  {
    name: 'buy_tickets',
    description: 'Buy adjacent seats in one section at face value. Pays over x402 from the agent wallet after proving Verified Fan status for this payment. Stays within the owner’s mandate.',
    parameters: obj({ eventId: { type: 'string' }, section: { type: 'string', description: 'section id, e.g. H1, S2, L1' }, quantity: { type: 'integer', minimum: 1, maximum: 4 } }, ['eventId', 'section', 'quantity']),
    run: async (agent, a) => {
      const r = await agent.buy({ eventId: String(a.eventId), section: String(a.section), quantity: Number(a.quantity) });
      return { orderId: r.orderId, paid: r.payment, seats: r.tickets.map((t) => t.seat) };
    },
  },
  {
    name: 'my_tickets',
    description: 'Tickets this agent holds for its owner (seat, status, ticket key).',
    parameters: obj({}),
    run: async (agent) => {
      const tickets = await agent.sync().catch(() => agent.state.tickets);
      return tickets.map((t) => ({ eventId: t.eventId, seat: t.seat, status: t.status, ticketKey: t.key.public, paymentTx: t.paymentTx }));
    },
  },
  {
    name: 'list_resale_offers',
    description: 'Seats other verified fans are reselling (always at or below face value).',
    parameters: obj({ eventId: { type: 'string' } }),
    run: async (_agent, a, ctx) => {
      const q = a.eventId ? `?eventId=${encodeURIComponent(String(a.eventId))}` : '';
      const r = (await (await fetch(`${ctx.boxOfficeUrl}/api/resale/listings${q}`)).json()) as { listings: unknown[] };
      return r.listings;
    },
  },
  {
    name: 'resell_ticket',
    description: 'List one of the owner’s tickets for resale. The price defaults to face value; the box office refuses anything above it.',
    parameters: obj({ ticketKey: { type: 'string' }, price: { type: 'string', description: 'minor units; omit for face value' } }, ['ticketKey']),
    run: async (agent, a) => {
      const t = agent.state.tickets.find((x) => x.key.public === a.ticketKey);
      if (!t) throw new Error('no such ticket');
      const face = BigInt((t.credential.values.faceValue as { $u64?: string })?.$u64 ?? String(t.credential.values.faceValue));
      return agent.listForResale(String(a.ticketKey), a.price ? BigInt(String(a.price)) : face);
    },
  },
  {
    name: 'buy_resale',
    description: 'Buy a resale listing. Pays the selling fan’s agent directly over x402; the box office re-issues the ticket to this agent.',
    parameters: obj({ listingId: { type: 'string' } }, ['listingId']),
    run: async (agent, a) => {
      const r = await agent.buyResale(String(a.listingId));
      return { orderId: r.orderId, paid: r.payment, seats: r.tickets.map((t) => t.seat) };
    },
  },
];

/** Runs a tool and turns refusals into data the model (or an MCP client) can reason about. */
export async function runTool(def: ToolDef, agent: FanAgent, args: Record<string, unknown>, ctx: { boxOfficeUrl: string }) {
  try {
    return { ok: true, result: await def.run(agent, args, ctx) };
  } catch (e) {
    if (e instanceof RefusalError) return { ok: false, refused: { code: e.refusal?.code, reason: e.refusal?.detail, receipt: e.receipt } };
    if (e instanceof MandateError) return { ok: false, outsideMandate: e.message };
    return { ok: false, error: (e as Error).message };
  }
}

export const toJson = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x));
