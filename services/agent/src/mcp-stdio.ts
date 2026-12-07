/**
 * Runs one fan's agent as a local MCP server over stdio, for desktop assistants:
 *   { "command": "pnpm", "args": ["--filter", "@stubborn/agent", "mcp"], "env": { "PERSONA": "mikkel-agent", "BOX_OFFICE_URL": "…" } }
 */
import { join } from 'node:path';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { buildMcpServer } from './mcp.ts';

const server = buildMcpServer(
  {
    boxOfficeUrl: (process.env.BOX_OFFICE_URL ?? 'http://localhost:8787').replace(/\/+$/, ''),
    stateDir: process.env.AGENT_STATE_DIR ?? join(process.cwd(), 'data', 'agents'),
  },
  process.env.PERSONA ?? 'mikkel-agent',
);
await server.connect(new StdioServerTransport());
