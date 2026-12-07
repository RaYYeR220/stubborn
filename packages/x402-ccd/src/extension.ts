// `concordium-credential-proof`: an x402 v2 extension that asks the payer to
// present a fresh zero-knowledge proof from a Concordium credential before the
// seller settles.
//
// Placement follows x402 v2 §5.1.2 / §5.2.2:
//   - PaymentRequired.extensions["concordium-credential-proof"] = { info, schema }
//     The seller states what it requires (`statements`, `registries`) and a
//     single-use `challenge` bound to this exact payment request.
//   - PaymentPayload.extensions["concordium-credential-proof"] = { info, schema }
//     The client echoes `info` unchanged and appends `info.presentation`
//     (append-only, as the spec requires for echoed extension info).
//
// The challenge binds the proof to one request rather than to the paying
// account, so a captured presentation is worthless for any other purchase,
// seller, price or resource.

import { createHash, timingSafeEqual } from 'node:crypto';
import type { PaymentPayload, PaymentRequirements } from '@x402/core/types';

export const CREDENTIAL_PROOF = 'concordium-credential-proof';
export const CREDENTIAL_PROOF_VERSION = 1;
export const CHALLENGE_DOMAIN = 'concordium-credential-proof:v1';

/** Everything the challenge commits to. */
export interface ChallengeBinding {
  network: string;
  payTo: string;
  asset: string;
  /** Atomic units, decimal string. */
  amount: string;
  /** Absolute URL of the protected resource, as sent in PaymentRequired.resource.url. */
  resource: string;
  /** Server-generated single-use nonce. */
  nonce: string;
  /** Unix seconds after which the challenge is void. */
  expiresAt: number;
}

export interface CredentialProofInfo {
  version: typeof CREDENTIAL_PROOF_VERSION;
  /** 32-byte lowercase hex: the value the proof must be generated for. */
  challenge: string;
  nonce: string;
  expiresAt: number;
  /** How the proof is bound. Always "request" in this version (see `deriveChallenge`). */
  binding: 'request';
  /** Seller-defined description of the claims to prove. Opaque to the transport. */
  statements: unknown;
  /** Seller-defined list of accepted credential registries/issuers. Opaque to the transport. */
  registries: unknown[];
  /** Appended by the client: the verifiable presentation, as JSON. */
  presentation?: unknown;
}

export interface CredentialProofExtension {
  info: CredentialProofInfo;
  schema: Record<string, unknown>;
}

export const CREDENTIAL_PROOF_SCHEMA: Record<string, unknown> = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  type: 'object',
  properties: {
    version: { const: CREDENTIAL_PROOF_VERSION },
    challenge: { type: 'string', pattern: '^[0-9a-f]{64}$' },
    nonce: { type: 'string', pattern: '^[A-Za-z0-9_-]{16,128}$' },
    expiresAt: { type: 'integer', minimum: 0 },
    binding: { const: 'request' },
    statements: {},
    registries: { type: 'array' },
    presentation: {},
  },
  required: ['version', 'challenge', 'nonce', 'expiresAt', 'binding', 'statements', 'registries'],
};

const NONCE_RE = /^[A-Za-z0-9_-]{16,128}$/;
const CHALLENGE_RE = /^[0-9a-f]{64}$/;
const AMOUNT_RE = /^\d+$/;

/**
 * sha256 over the pipe-joined binding, hex encoded:
 *
 *   concordium-credential-proof:v1|network|payTo|asset|amount|nonce|expiresAt|resource
 *
 * `resource` goes last because a URL may itself contain "|"; every other field
 * is checked to be pipe-free, so the preimage is unambiguous.
 */
export function deriveChallenge(binding: ChallengeBinding): string {
  const { network, payTo, asset, amount, resource, nonce, expiresAt } = binding;
  for (const [name, value] of Object.entries({ network, payTo, asset, amount, nonce })) {
    if (typeof value !== 'string' || value.length === 0 || value.includes('|')) {
      throw new TypeError(`challenge binding field "${name}" must be a non-empty string without "|"`);
    }
  }
  if (!AMOUNT_RE.test(amount)) throw new TypeError('challenge binding amount must be a decimal integer string');
  if (!NONCE_RE.test(nonce)) throw new TypeError('challenge binding nonce must match [A-Za-z0-9_-]{16,128}');
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= 0) throw new TypeError('challenge binding expiresAt must be unix seconds');
  if (typeof resource !== 'string' || resource.length === 0) throw new TypeError('challenge binding resource must be a URL');

  const preimage = [CHALLENGE_DOMAIN, network, payTo, asset, amount, nonce, String(expiresAt), resource].join('|');
  return createHash('sha256').update(preimage, 'utf8').digest('hex');
}

export function bindingFor(requirement: Pick<PaymentRequirements, 'network' | 'payTo' | 'asset' | 'amount'>, resource: string, nonce: string, expiresAt: number): ChallengeBinding {
  return { network: requirement.network, payTo: requirement.payTo, asset: requirement.asset, amount: requirement.amount, resource, nonce, expiresAt };
}

/** Constant-time comparison of two challenge strings. */
export function sameChallenge(a: string, b: string): boolean {
  const x = Buffer.from(a, 'utf8');
  const y = Buffer.from(b, 'utf8');
  return x.length === y.length && timingSafeEqual(x, y);
}

export function buildCredentialProofExtension(input: {
  challenge: string;
  nonce: string;
  expiresAt: number;
  statements: unknown;
  registries?: unknown[];
}): CredentialProofExtension {
  return {
    info: {
      version: CREDENTIAL_PROOF_VERSION,
      challenge: input.challenge,
      nonce: input.nonce,
      expiresAt: input.expiresAt,
      binding: 'request',
      statements: input.statements,
      registries: input.registries ?? [],
    },
    schema: CREDENTIAL_PROOF_SCHEMA,
  };
}

export type ParseResult<T> = { ok: true; value: T } | { ok: false; reason: string };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Strictly validates extension `info` as received from either side. */
export function parseCredentialProofInfo(value: unknown): ParseResult<CredentialProofInfo> {
  if (!isObject(value)) return { ok: false, reason: 'info must be an object' };
  if (value.version !== CREDENTIAL_PROOF_VERSION) return { ok: false, reason: `unsupported version ${String(value.version)}` };
  if (typeof value.challenge !== 'string' || !CHALLENGE_RE.test(value.challenge)) return { ok: false, reason: 'challenge must be 64 lowercase hex chars' };
  if (typeof value.nonce !== 'string' || !NONCE_RE.test(value.nonce)) return { ok: false, reason: 'nonce is malformed' };
  if (!Number.isSafeInteger(value.expiresAt) || (value.expiresAt as number) <= 0) return { ok: false, reason: 'expiresAt must be unix seconds' };
  if (value.binding !== 'request') return { ok: false, reason: `unsupported binding ${String(value.binding)}` };
  if (!('statements' in value) || value.statements === undefined) return { ok: false, reason: 'statements are required' };
  if (!Array.isArray(value.registries)) return { ok: false, reason: 'registries must be an array' };
  return { ok: true, value: value as unknown as CredentialProofInfo };
}

/** Reads our extension from a PaymentRequired-style `extensions` map. */
export function readCredentialProofExtension(extensions: Record<string, unknown> | undefined): ParseResult<CredentialProofExtension> | undefined {
  const raw = extensions?.[CREDENTIAL_PROOF];
  if (raw === undefined) return undefined;
  if (!isObject(raw)) return { ok: false, reason: 'extension must be an object' };
  const info = parseCredentialProofInfo(raw.info);
  if (!info.ok) return info;
  return { ok: true, value: { info: info.value, schema: isObject(raw.schema) ? raw.schema : CREDENTIAL_PROOF_SCHEMA } };
}

export type PresentedProof = { info: CredentialProofInfo; presentation: unknown };

export type PresentedProofResult =
  | { ok: true; value: PresentedProof }
  | { ok: false; reason: 'credential_proof_required' | 'credential_proof_malformed' | 'credential_presentation_missing'; detail?: string };

/** Reads the echoed extension plus the appended presentation from a PaymentPayload. */
export function readPresentedProof(payload: Pick<PaymentPayload, 'extensions'>): PresentedProofResult {
  const ext = readCredentialProofExtension(payload.extensions);
  if (!ext) return { ok: false, reason: 'credential_proof_required' };
  if (!ext.ok) return { ok: false, reason: 'credential_proof_malformed', detail: ext.reason };
  const { presentation } = ext.value.info;
  if (presentation === undefined || presentation === null || presentation === '') {
    return { ok: false, reason: 'credential_presentation_missing' };
  }
  return { ok: true, value: { info: ext.value.info, presentation } };
}

/**
 * Client-side check before proving anything: the challenge must be the one
 * this exact payment request implies, and must not have expired. Returns a
 * reason code on failure.
 */
export function checkChallengeBinding(
  info: CredentialProofInfo,
  requirement: Pick<PaymentRequirements, 'network' | 'payTo' | 'asset' | 'amount'>,
  resource: string,
  nowSeconds: number,
): 'credential_challenge_unbound' | 'credential_challenge_expired' | undefined {
  let expected: string;
  try {
    expected = deriveChallenge(bindingFor(requirement, resource, info.nonce, info.expiresAt));
  } catch {
    return 'credential_challenge_unbound';
  }
  if (!sameChallenge(expected, info.challenge)) return 'credential_challenge_unbound';
  if (nowSeconds >= info.expiresAt) return 'credential_challenge_expired';
  return undefined;
}

/** Copy of the payload's extensions with ours removed (the facilitator does not need the presentation). */
export function withoutCredentialProof(extensions: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!extensions || !(CREDENTIAL_PROOF in extensions)) return extensions;
  const { [CREDENTIAL_PROOF]: _omitted, ...rest } = extensions;
  return Object.keys(rest).length > 0 ? rest : undefined;
}
