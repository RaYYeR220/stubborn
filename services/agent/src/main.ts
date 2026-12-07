/** Starts the fans' agents service. */
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import { createAgentApp } from './app.ts';

const port = Number(process.env.PORT ?? 8788);
const { app } = createAgentApp({
  boxOfficeUrl: (process.env.BOX_OFFICE_URL ?? 'http://localhost:8787').replace(/\/+$/, ''),
  stateDir: process.env.AGENT_STATE_DIR ?? join(process.cwd(), 'data', 'agents'),
  publicUrl: (process.env.PUBLIC_URL ?? `http://localhost:${port}`).replace(/\/+$/, ''),
  adminToken: process.env.ADMIN_TOKEN,
  rateLimit: { max: Number(process.env.RATE_LIMIT_MAX ?? 30), windowMs: Number(process.env.RATE_LIMIT_WINDOW_MS ?? 600_000) },
});

serve({ fetch: app.fetch, port, hostname: process.env.HOST ?? '0.0.0.0' }, () => {
  console.log(JSON.stringify({ level: 'info', msg: 'agents listening', port }));
});
