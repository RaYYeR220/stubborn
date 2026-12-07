// Entry point: `pnpm --filter @stubborn/facilitator start`.
// Configuration comes from the environment; see config.ts.

import { serve } from '@hono/node-server';
import { createFacilitatorApp } from './app.ts';
import { ConfigError, loadConfig } from './config.ts';
import { createFacilitator } from './facilitator.ts';
import { createLogger } from './log.ts';

const boot = createLogger({ service: 'facilitator' });

let config;
try {
  config = loadConfig();
} catch (error) {
  boot.error('config.invalid', { error: (error as Error).message });
  process.exit(error instanceof ConfigError ? 78 : 1);
}

const log = createLogger({ service: 'facilitator' }, { level: config.logLevel });
const facilitator = createFacilitator(config, log);

try {
  const { sponsorBalanceMicroCcd, genesis } = await facilitator.preflight();
  log.info('preflight.ok', {
    network: config.network,
    genesis,
    sponsor: facilitator.sponsor,
    sponsorSource: config.sponsor.source === 'env' ? 'env' : 'file',
    sponsorBalanceMicroCcd,
    allowedPayTo: config.allowedPayTo,
    auth: config.apiKey ? 'bearer' : 'none',
  });
} catch (error) {
  log.error('preflight.failed', { error: (error as Error).message });
  process.exit(1);
}

const app = createFacilitatorApp(facilitator, log);
const server = serve({ fetch: app.fetch, port: config.port, hostname: config.host }, (info) => {
  log.info('listening', { host: info.address, port: info.port });
});

const shutdown = (signal: string) => {
  log.info('shutdown', { signal });
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5_000).unref();
};
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
