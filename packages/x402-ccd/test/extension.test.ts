import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  CREDENTIAL_PROOF,
  bindingFor,
  buildCredentialProofExtension,
  checkChallengeBinding,
  deriveChallenge,
  parseCredentialProofInfo,
  readPresentedProof,
  withoutCredentialProof,
  type ChallengeBinding,
} from '../src/extension.ts';
import { assemblePaymentPayload } from '../src/payment.ts';
import type { PaymentRequired, PaymentRequirements } from '@x402/core/types';

const binding: ChallengeBinding = {
  network: 'ccd:4221332d34e1694168c2a0c0b3fd0f27',
  payTo: '4ZJvEp4P9rVnPZz7RL6jJsZ5bdyTVQqWfRKd9AwH5fChBpjEVv',
  asset: 'CCD',
  amount: '2000000',
  resource: 'http://localhost:4402/demo/ticket',
  nonce: 'abcdefghijklmnop0123',
  expiresAt: 1_800_000_000,
};

const requirement: PaymentRequirements = {
  scheme: 'exact',
  network: binding.network as PaymentRequirements['network'],
  amount: binding.amount,
  asset: binding.asset,
  payTo: binding.payTo,
  maxTimeoutSeconds: 60,
  extra: { feePayer: 'sponsor', paymentFlow: 'upfront' },
};

test('challenge is sha256 over the documented pipe-joined preimage', () => {
  const preimage = [
    'concordium-credential-proof:v1',
    binding.network,
    binding.payTo,
    binding.asset,
    binding.amount,
    binding.nonce,
    String(binding.expiresAt),
    binding.resource,
  ].join('|');
  assert.equal(deriveChallenge(binding), createHash('sha256').update(preimage).digest('hex'));
  assert.match(deriveChallenge(binding), /^[0-9a-f]{64}$/);
});

test('every bound field changes the challenge', () => {
  const base = deriveChallenge(binding);
  const variants: Partial<ChallengeBinding>[] = [
    { network: 'ccd:9dd9ca4d19e9393877d2c44b70f89acb' },
    { payTo: '3duhG2PTLwwRoptKzbHxZTfqQBZuGsQBRScLWZh9tLLtPSE5uY' },
    { asset: 'EURR' },
    { amount: '2000001' },
    { resource: 'http://localhost:4402/demo/ticket?match=2' },
    { nonce: 'abcdefghijklmnop0124' },
    { expiresAt: binding.expiresAt + 1 },
  ];
  for (const v of variants) assert.notEqual(deriveChallenge({ ...binding, ...v }), base, JSON.stringify(v));
});

test('a "|" in the resource URL is allowed and cannot be confused with other fields', () => {
  const a = deriveChallenge({ ...binding, resource: 'http://x/a|b' });
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.throws(() => deriveChallenge({ ...binding, payTo: 'a|b' }), /without "\|"/);
});

test('malformed binding fields are refused', () => {
  assert.throws(() => deriveChallenge({ ...binding, amount: '1.5' }));
  assert.throws(() => deriveChallenge({ ...binding, nonce: 'short' }));
  assert.throws(() => deriveChallenge({ ...binding, expiresAt: 0 }));
  assert.throws(() => deriveChallenge({ ...binding, resource: '' }));
});

const ext = buildCredentialProofExtension({
  challenge: deriveChallenge(binding),
  nonce: binding.nonce,
  expiresAt: binding.expiresAt,
  statements: { age: { gte: 18 } },
  registries: [{ cis4: '<12800,0>' }],
});

test('extension info parses strictly', () => {
  assert.equal(parseCredentialProofInfo(ext.info).ok, true);
  assert.equal(parseCredentialProofInfo({ ...ext.info, version: 2 }).ok, false);
  assert.equal(parseCredentialProofInfo({ ...ext.info, challenge: 'ABC' }).ok, false);
  assert.equal(parseCredentialProofInfo({ ...ext.info, registries: 'x' }).ok, false);
  assert.equal(parseCredentialProofInfo({ ...ext.info, binding: 'account' }).ok, false);
  const { statements: _s, ...noStatements } = ext.info;
  assert.equal(parseCredentialProofInfo(noStatements).ok, false);
  assert.equal(parseCredentialProofInfo(null).ok, false);
});

test('readPresentedProof distinguishes missing, malformed and presentation-less payloads', () => {
  assert.deepEqual(readPresentedProof({}), { ok: false, reason: 'credential_proof_required' });
  assert.equal(readPresentedProof({ extensions: { [CREDENTIAL_PROOF]: { info: { version: 9 } } } }).ok, false);
  const malformed = readPresentedProof({ extensions: { [CREDENTIAL_PROOF]: 'nope' } });
  assert.equal(!malformed.ok && malformed.reason, 'credential_proof_malformed');
  const bare = readPresentedProof({ extensions: { [CREDENTIAL_PROOF]: ext } });
  assert.equal(!bare.ok && bare.reason, 'credential_presentation_missing');
  const full = readPresentedProof({ extensions: { [CREDENTIAL_PROOF]: { ...ext, info: { ...ext.info, presentation: { proof: 1 } } } } });
  assert.ok(full.ok);
  assert.deepEqual(full.ok && full.value.presentation, { proof: 1 });
});

test('client-side binding check catches a challenge minted for another payment', () => {
  const now = binding.expiresAt - 60;
  assert.equal(checkChallengeBinding(ext.info, requirement, binding.resource, now), undefined);
  assert.equal(checkChallengeBinding(ext.info, { ...requirement, amount: '1' }, binding.resource, now), 'credential_challenge_unbound');
  assert.equal(checkChallengeBinding(ext.info, requirement, 'http://evil.example/demo/ticket', now), 'credential_challenge_unbound');
  assert.equal(checkChallengeBinding(ext.info, requirement, binding.resource, binding.expiresAt), 'credential_challenge_expired');
});

test('the payment payload echoes server extensions and appends only the presentation', () => {
  const paymentRequired: PaymentRequired = {
    x402Version: 2,
    resource: { url: binding.resource },
    accepts: [requirement],
    extensions: { [CREDENTIAL_PROOF]: ext, 'payment-identifier': { info: { required: false }, schema: {} } },
  };
  const payload = assemblePaymentPayload({ paymentRequired, requirement, schemePayload: { signedTransaction: {} }, presentation: 'ok' });
  const echoed = payload.extensions?.[CREDENTIAL_PROOF] as typeof ext;
  assert.deepEqual({ ...echoed.info, presentation: undefined }, { ...ext.info, presentation: undefined });
  assert.equal(echoed.info.presentation, 'ok');
  assert.deepEqual(echoed.schema, ext.schema);
  assert.deepEqual(payload.extensions?.['payment-identifier'], paymentRequired.extensions!['payment-identifier']);
  assert.equal((paymentRequired.extensions![CREDENTIAL_PROOF] as typeof ext).info.presentation, undefined, 'input not mutated');
});

test('withoutCredentialProof strips only our extension', () => {
  assert.equal(withoutCredentialProof({ [CREDENTIAL_PROOF]: ext }), undefined);
  assert.deepEqual(withoutCredentialProof({ [CREDENTIAL_PROOF]: ext, other: 1 }), { other: 1 });
  assert.equal(withoutCredentialProof(undefined), undefined);
});

test('bindingFor takes price and recipient from the requirement', () => {
  assert.deepEqual(bindingFor(requirement, binding.resource, binding.nonce, binding.expiresAt), binding);
});
