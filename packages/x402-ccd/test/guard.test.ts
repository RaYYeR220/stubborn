import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { PaymentRequired, PaymentRequirements } from '@x402/core/types';
import { checkMaxAmount, selectRequirement } from '../src/guard.ts';
import { encodeMemo, MAX_MEMO_BYTES } from '../src/payment.ts';

const TESTNET = 'ccd:4221332d34e1694168c2a0c0b3fd0f27' as const;

test('amounts at or below the cap pass', () => {
  assert.deepEqual(checkMaxAmount({ asset: 'CCD', amount: '2000000' }, { asset: 'CCD', amount: '2000000' }), { ok: true });
  assert.deepEqual(checkMaxAmount({ asset: 'CCD', amount: '1' }, { asset: 'ccd', amount: '2000000' }), { ok: true });
});

test('anything above the cap is refused, including beyond 2^53', () => {
  assert.deepEqual(checkMaxAmount({ asset: 'CCD', amount: '2000001' }, { asset: 'CCD', amount: '2000000' }), { ok: false, reason: 'amount_exceeds_max' });
  assert.deepEqual(
    checkMaxAmount({ asset: 'CCD', amount: '9007199254740993' }, { asset: 'CCD', amount: '9007199254740992' }),
    { ok: false, reason: 'amount_exceeds_max' },
  );
});

test('another asset is refused even if the number is lower', () => {
  assert.deepEqual(checkMaxAmount({ asset: 'EURR', amount: '1' }, { asset: 'CCD', amount: '2000000' }), { ok: false, reason: 'asset_mismatch' });
});

test('malformed amounts are refused, not coerced', () => {
  for (const amount of ['1.5', '-1', '', '0x10', '1e6', ' 1', '1 ']) {
    assert.deepEqual(checkMaxAmount({ asset: 'CCD', amount }, { asset: 'CCD', amount: '2000000' }), { ok: false, reason: 'invalid_amount' }, amount);
  }
  assert.deepEqual(checkMaxAmount({ asset: 'CCD', amount: '1' }, { asset: 'CCD', amount: 'lots' }), { ok: false, reason: 'invalid_amount' });
});

const req = (over: Partial<PaymentRequirements> & { extra?: Record<string, unknown> }): PaymentRequirements => ({
  scheme: 'exact',
  network: TESTNET,
  amount: '2000000',
  asset: 'CCD',
  payTo: 'seller',
  maxTimeoutSeconds: 60,
  extra: { feePayer: 'sponsor' },
  ...over,
});

test('selectRequirement picks the Concordium exact entry for our network and asset', () => {
  const pr: PaymentRequired = {
    x402Version: 2,
    resource: { url: 'http://x' },
    accepts: [
      req({ network: 'eip155:8453' }),
      req({ asset: 'EURR' }),
      req({ scheme: 'upto' }),
      req({ extra: {} }),
      req({ extra: { feePayer: 'sponsor', paymentFlow: 'escrow' } }),
      req({ payTo: 'the-one', extra: { feePayer: 'sponsor', paymentFlow: 'upfront' } }),
    ],
  };
  assert.equal(selectRequirement(pr, { network: TESTNET, asset: 'ccd' })?.payTo, 'the-one');
  assert.equal(selectRequirement({ ...pr, accepts: pr.accepts.slice(0, 5) }, { network: TESTNET, asset: 'CCD' }), undefined);
});

test('memo is CBOR text and limited to 256 bytes', () => {
  assert.equal(Buffer.from(encodeMemo('order:1')).toString('hex'), '676f726465723a31');
  assert.equal(encodeMemo('x'.repeat(254)).byteLength, MAX_MEMO_BYTES);
  assert.throws(() => encodeMemo('x'.repeat(255)), RangeError);
});
