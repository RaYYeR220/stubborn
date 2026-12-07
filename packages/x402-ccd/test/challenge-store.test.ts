import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryChallengeStore } from '../src/challenge-store.ts';

const record = (nonce: string, expiresAt: number) => ({ nonce, challenge: 'c'.repeat(64), expiresAt });

test('a challenge can be redeemed exactly once', () => {
  const store = new MemoryChallengeStore({ now: () => 100 });
  store.put(record('n1', 200));
  assert.equal(store.take('n1', 150).ok, true);
  assert.deepEqual(store.take('n1', 150), { ok: false, reason: 'credential_challenge_replayed' });
});

test('unknown and expired nonces are refused with distinct reasons', () => {
  const store = new MemoryChallengeStore({ now: () => 100 });
  store.put(record('n1', 200));
  assert.deepEqual(store.take('nope', 150), { ok: false, reason: 'credential_challenge_unknown' });
  assert.deepEqual(store.take('n1', 200), { ok: false, reason: 'credential_challenge_expired' });
  assert.deepEqual(store.take('n1', 250), { ok: false, reason: 'credential_challenge_expired' });
});

test('records are swept after expiry plus retention', () => {
  let now = 100;
  const store = new MemoryChallengeStore({ retentionSeconds: 50, now: () => now });
  store.put(record('old', 120));
  now = 171;
  store.put(record('new', 300));
  assert.equal(store.size, 1);
  assert.deepEqual(store.take('old', now), { ok: false, reason: 'credential_challenge_unknown' });
});

test('the store is bounded', () => {
  const store = new MemoryChallengeStore({ maxEntries: 3, now: () => 0 });
  for (let i = 0; i < 5; i++) store.put(record(`n${i}`, 1_000));
  assert.equal(store.size, 3);
  assert.equal(store.take('n0', 1).ok, false);
  assert.equal(store.take('n4', 1).ok, true);
});

test('nonce collisions are rejected rather than overwritten', () => {
  const store = new MemoryChallengeStore({ now: () => 0 });
  store.put(record('n1', 10));
  assert.throws(() => store.put(record('n1', 10)), /collision/);
});
