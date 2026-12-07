import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import {
  TESTNET_POLICY, badgeOnly, decide, demoEvents, sectionOf, capacity, toMinor, formatMinor, CCD,
  makeReceipt, checkReceipt, GENESIS, merkleRoot, merkleProof, verifyMerkleProof, anchorPayload, parseAnchor,
  publicKeyOf, signHex, canonical, listingChecks, acceptedChallenges, passChallenge, passWindow,
  type RegistryFacts, type FanClaims,
} from '../src/index.ts';

const now = new Date('2026-12-08T12:00:00Z');
const [event] = demoEvents(CCD, now);
const key = 'ab'.repeat(32);

const goodRegistry: RegistryFacts = {
  tokenId: 1801n, active: true, cardMatches: true, ownerAccount: '44V1…',
  ownerIdentity: { provider: 0, providerName: 'Test IDP (Personal)', business: false, validTo: '203112' },
  keyBound: true, walletMatches: true,
};
const goodFan: FanClaims = { valid: true, status: 'active', fanId: 'f1', adult: true, homeFan: true, agentId: 1801n, holderKey: key };
const req = (section: string, extra: Partial<{ quantity: number; alreadyHeld: number }> = {}) => ({
  event, section: sectionOf(event, section), quantity: extra.quantity ?? 2, alreadyHeld: extra.alreadyHeld ?? 0, now, requestKey: key, fanHolderOnRecord: key,
});

test('venue: amounts and capacity', () => {
  assert.equal(toMinor('24.5', CCD), 24_500_000n);
  assert.equal(formatMinor(24_500_000n, CCD), '24.5 CCD');
  assert.ok(capacity(event) > 2500);
});

test('a verified home fan may buy in the home end', () => {
  const d = decide(goodRegistry, goodFan, req('H1'), TESTNET_POLICY);
  assert.equal(d.ok, true, d.refusal?.detail);
});

test('a non-resident is refused the home end but may sit on the side', () => {
  const fan = { ...goodFan, homeFan: false };
  assert.equal(decide(goodRegistry, fan, req('H1'), TESTNET_POLICY).refusal?.code, 'zone.home');
  assert.equal(decide(goodRegistry, fan, req('S2'), TESTNET_POLICY).ok, true);
});

test('a minor is refused the 18+ lounge', () => {
  assert.equal(decide(goodRegistry, { ...goodFan, adult: false }, req('L1'), TESTNET_POLICY).refusal?.code, 'zone.adult');
});

test('a credential copied to another agent is refused, the badge-only control lets it through', () => {
  const copied = { ...goodFan, agentId: 999n };
  assert.equal(decide(goodRegistry, copied, req('S2'), TESTNET_POLICY).refusal?.code, 'fan.boundToAgent');
  assert.equal(badgeOnly(goodRegistry).ok, true);
});

test('a revoked agent is refused by both', () => {
  const revoked = { ...goodRegistry, active: false };
  assert.equal(decide(revoked, goodFan, req('S2'), TESTNET_POLICY).ok, false);
  assert.equal(badgeOnly(revoked).ok, false);
});

test('per-fan cap counts tickets already held', () => {
  assert.equal(decide(goodRegistry, goodFan, req('S2', { quantity: 2, alreadyHeld: 3 }), TESTNET_POLICY).refusal?.code, 'cap.perFan');
});

test('resale above face value cannot be listed', () => {
  const section = sectionOf(event, 'S2');
  const over = listingChecks({ event, section, price: section.faceValue + 1n, sellerHolds: true, now });
  assert.equal(over.find((c) => !c.ok)?.code, 'resale.price');
  const at = listingChecks({ event, section, price: section.faceValue, sellerHolds: true, now });
  assert.ok(at.every((c) => c.ok));
});

test('receipts chain, sign and verify', () => {
  const secret = randomBytes(32).toString('hex');
  const agentSecret = randomBytes(32).toString('hex');
  const pub = publicKeyOf(secret);
  const body = {
    kind: 'sale' as const, eventId: event.id, seat: { section: 'S2', row: '3', seat: '7' },
    agent: { tokenId: '1801', owner: '44V1…', key: publicKeyOf(agentSecret) }, checks: [], at: now.toISOString(),
  };
  const r1 = makeReceipt(body, 1, GENESIS, secret);
  r1.agentSig = signHex(agentSecret, r1.hash);
  assert.deepEqual(checkReceipt(r1, pub, GENESIS), { hashOk: true, chainOk: true, boxOfficeSigOk: true, agentSigOk: true });
  const r2 = makeReceipt({ ...body, kind: 'entry' }, 2, r1.hash, secret);
  assert.equal(checkReceipt(r2, pub, r1.hash).chainOk, true);
  const tampered = { ...r1, seat: { section: 'S2', row: '3', seat: '8' } };
  assert.equal(checkReceipt(tampered, pub).hashOk, false);
});

test('merkle proofs verify for every leaf, including odd batches', () => {
  for (const n of [1, 2, 3, 5, 8, 13]) {
    const hashes = Array.from({ length: n }, () => randomBytes(32).toString('hex'));
    const root = merkleRoot(hashes);
    hashes.forEach((h, i) => assert.ok(verifyMerkleProof(h, merkleProof(hashes, i), root), `n=${n} i=${i}`));
    assert.equal(verifyMerkleProof(randomBytes(32).toString('hex'), merkleProof(hashes, 0), root), n === 0);
  }
});

test('anchor payload round-trips and fits a RegisterData transaction', () => {
  const root = 'a'.repeat(64);
  const p = anchorPayload(root, 1, 42, 'b'.repeat(64));
  assert.ok(Buffer.byteLength(p) <= 256);
  assert.deepEqual(parseAnchor(p), { root, first: 1, last: 42, lastHashPrefix: 'b'.repeat(16) });
});

test('canonical JSON is key-order independent and handles bigint', () => {
  assert.equal(canonical({ b: 1n, a: [2, { d: 1, c: 2 }] }), canonical({ a: [2, { c: 2, d: 1 }], b: 1n }));
});

test('gate challenges rotate per window and accept the previous one', () => {
  const t = new Date('2026-12-08T12:00:07Z');
  const [cur, prev] = acceptedChallenges(event.id, 'G1', t);
  assert.equal(cur, passChallenge(event.id, 'G1', passWindow(t)));
  assert.notEqual(cur, prev);
  assert.notEqual(cur, passChallenge(event.id, 'G2', passWindow(t)));
});

test('agent request signatures bind method, path, body, agent and time', async () => {
  const { signRequest, checkRequestSignature } = await import('../src/api.ts');
  const secret = randomBytes(32).toString('hex');
  const key = { secret, public: publicKeyOf(secret) };
  const body = JSON.stringify({ eventId: 'E', section: 'S2', quantity: 2 });
  const h = signRequest({ method: 'POST', path: '/api/quotes', body, agentId: '1801', key, now });
  const headers = (n: string) => h[n];
  assert.deepEqual(checkRequestSignature({ method: 'POST', path: '/api/quotes', body, headers, now }), { ok: true, agentId: '1801', key: key.public });
  assert.equal(checkRequestSignature({ method: 'POST', path: '/api/quotes', body: body + ' ', headers, now }).ok, false);
  assert.equal(checkRequestSignature({ method: 'POST', path: '/api/other', body, headers, now }).ok, false);
  const later = new Date(now.getTime() + 5 * 60_000);
  assert.equal(checkRequestSignature({ method: 'POST', path: '/api/quotes', body, headers, now: later }).ok, false);
});
