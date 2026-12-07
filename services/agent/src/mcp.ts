/**
 * The fan's agent as an MCP server: any MCP-capable agent a fan already runs (a desktop assistant, an agent
 * framework) gets the same tools, bound to one fan's registered agent and its mandate. Served over streamable HTTP
 * at /mcp?persona=<agent> and over stdio (src/mcp-stdio.ts).
 */
import type { Hono } from 'hono';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { TOOLS, runTool, toJson } from './tools.ts';
import { makeAgent, personaInfo, exclusive, type AgentContext } from './personas.ts';

const SHAPES: Record<string, Record<string, z.ZodType>> = {
  list_matches: {},
  check_box_office: {},
  buy_tickets: { eventId: z.string(), section: z.string().describe('section id, e.g. H1, S2, L1'), quantity: z.number().int().min(1).max(4) },
  my_tickets: {},
  list_resale_offers: { eventId: z.string().optional() },
  resell_ticket: { ticketKey: z.string(), price: z.string().optional().describe('minor units; omit for face value') },
  buy_resale: { listingId: z.string() },
};

export function buildMcpServer(ctx: AgentContext, slug: string) {
  const info = personaInfo(slug);
  const server = new McpServer({ name: 'stubborn-fan-agent', version: '0.1.0' });
  for (const tool of TOOLS) {
    server.registerTool(
      tool.name,
      { title: tool.name.replace(/_/g, ' '), description: `${tool.description} (Agent for: ${info.label}.)`, inputSchema: SHAPES[tool.name] ?? {} },
      async (args: Record<string, unknown>) => {
        const out = await exclusive(slug, () => runTool(tool, makeAgent(ctx, slug).agent, args ?? {}, ctx));
        return { content: [{ type: 'text' as const, text: toJson(out) }], isError: !out.ok };
      },
    );
  }
  return server;
}

export function mountMcp(app: Hono, ctx: AgentContext, limited: (c: { req: { header: (n: string) => string | undefined } }) => boolean = () => false) {
  app.all('/mcp', async (c) => {
    if (c.req.method === 'POST' && limited(c)) return c.json({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'rate limited' } }, 429);
    const slug = c.req.query('persona') ?? 'mikkel-agent';
    try {
      personaInfo(slug);
    } catch {
      return c.json({ error: 'unknown persona' }, 404);
    }
    const server = buildMcpServer(ctx, slug);
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    return transport.handleRequest(c.req.raw);
  });
}
