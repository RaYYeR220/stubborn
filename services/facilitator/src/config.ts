import fs from 'node:fs';
import path from 'node:path';
import { TESTNET } from '@stubborn/chain';
import type { Network } from '@x402/core/types';
import { isLogLevel, type LogLevel } from './log.ts';

export interface FacilitatorConfig {
  host: string;
  port: number;
  network: Network;
  grpc: { host: string; port: number; useTls: boolean };
  sponsor: { address: string; privateKey: string; source: string };
  /** How long settle waits for ConcordiumBFT finalization before answering `settlement_pending`. */
  finalizationTimeoutMs: number;
  /** Upper bound on how far in the future a payment transaction may expire. */
  maxExpiryOffsetSeconds: number;
  /** When set, only payments to these accounts are sponsored. */
  allowedPayTo?: string[];
  /** When set, /verify and /settle require `Authorization: Bearer <key>`. */
  apiKey?: string;
  /** Largest accepted request body, in bytes. */
  maxBodyBytes: number;
  logLevel: LogLevel;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

type Env = Record<string, string | undefined>;

/** Finds `relative` from `start` or any parent directory (so `secrets/x.json` works from a package dir). */
export function resolveUpwards(relative: string, start: string): string | undefined {
  if (path.isAbsolute(relative)) return fs.existsSync(relative) ? relative : undefined;
  let dir = path.resolve(start);
  for (;;) {
    const candidate = path.join(dir, relative);
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

function intFrom(env: Env, key: string, fallback: number, min: number, max: number): number {
  const raw = env[key];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new ConfigError(`${key} must be an integer in [${min}, ${max}], got "${raw}"`);
  }
  return value;
}

function loadSponsor(env: Env, cwd: string): FacilitatorConfig['sponsor'] {
  const address = env.CCD_FACILITATOR_ADDRESS?.trim();
  const privateKey = env.CCD_FACILITATOR_PRIVATE_KEY?.trim();
  if (address || privateKey) {
    if (!address || !privateKey) {
      throw new ConfigError('CCD_FACILITATOR_ADDRESS and CCD_FACILITATOR_PRIVATE_KEY must be set together');
    }
    return { address, privateKey, source: 'env' };
  }

  const secretsPath = env.SPONSOR_SECRETS?.trim() || 'secrets/sponsor.json';
  const file = resolveUpwards(secretsPath, cwd);
  if (!file) throw new ConfigError(`sponsor secrets not found: ${secretsPath}`);
  let parsed: { account?: { address?: unknown }; signKey?: unknown };
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new ConfigError(`sponsor secrets unreadable (${file}): ${(error as Error).message}`);
  }
  const fileAddress = parsed.account?.address;
  const signKey = parsed.signKey;
  if (typeof fileAddress !== 'string' || typeof signKey !== 'string') {
    throw new ConfigError(`sponsor secrets ${file} must contain account.address and signKey`);
  }
  return { address: fileAddress, privateKey: signKey, source: file };
}

export function loadConfig(env: Env = process.env, cwd: string = process.cwd()): FacilitatorConfig {
  const network = (env.NETWORK?.trim() || TESTNET.caip2) as Network;
  if (network !== TESTNET.caip2) {
    throw new ConfigError(`this facilitator runs on Concordium testnet only (${TESTNET.caip2}), got ${network}`);
  }

  if (env.CCD_FACILITATOR_PRIVATE_KEY && !/^[0-9a-fA-F]{64}$/.test(env.CCD_FACILITATOR_PRIVATE_KEY.trim())) {
    throw new ConfigError('CCD_FACILITATOR_PRIVATE_KEY must be a 32-byte hex ed25519 key');
  }

  const logLevel = env.LOG_LEVEL?.trim() || 'info';
  if (!isLogLevel(logLevel)) throw new ConfigError(`LOG_LEVEL must be debug|info|warn|error, got ${logLevel}`);

  const allowedPayTo = env.ALLOWED_PAY_TO?.split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  return {
    host: env.HOST?.trim() || '0.0.0.0',
    port: intFrom(env, 'PORT', 4021, 1, 65535),
    network,
    grpc: {
      host: env.CCD_GRPC_HOST?.trim() || TESTNET.grpcHost,
      port: intFrom(env, 'CCD_GRPC_PORT', TESTNET.grpcPort, 1, 65535),
      useTls: env.CCD_GRPC_TLS !== 'false',
    },
    sponsor: loadSponsor(env, cwd),
    finalizationTimeoutMs: intFrom(env, 'FINALIZATION_TIMEOUT_MS', 60_000, 1_000, 600_000),
    maxExpiryOffsetSeconds: intFrom(env, 'MAX_EXPIRY_OFFSET_SECONDS', 600, 10, 600),
    allowedPayTo: allowedPayTo && allowedPayTo.length > 0 ? allowedPayTo : undefined,
    apiKey: env.FACILITATOR_API_KEY?.trim() || undefined,
    maxBodyBytes: intFrom(env, 'MAX_BODY_BYTES', 256 * 1024, 1024, 4 * 1024 * 1024),
    logLevel,
  };
}
