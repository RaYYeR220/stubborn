import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BoxOfficeDb } from '../src/db.ts';
import { demoEvents } from '@stubborn/core';

const fresh = () => {
  const db = new BoxOfficeDb(':memory:');
  db.upsertEvent(demoEvents()[0]);
  return db;
};

test('nested transactions join the outer one', () => {
  const db = fresh();
  db.putChallenge('q1', 'quote', '-', { a: 1 }, 60);
  const taken = db.tx(() => db.takeChallenge('q1', 'quote'));
  assert.ok(taken);
  assert.equal(db.takeChallenge('q1', 'quote'), null, 'a challenge is single use');
});

test('a failed inner step rolls the whole unit back', () => {
  const db = fresh();
  db.putChallenge('q2', 'quote', '-', {}, 60);
  assert.throws(() => db.tx(() => { db.takeChallenge('q2', 'quote'); throw new Error('boom'); }));
  assert.ok(db.takeChallenge('q2', 'quote'), 'the challenge was not consumed by the rolled-back unit');
});

test('a seat sells only to the agent holding it', () => {
  const db = fresh();
  const e = demoEvents()[0];
  const seats = db.holdSeats(e.id, 'S2', 2, '1953')!;
  assert.equal(db.markSold(e.id, 'S2', seats[0].row, seats[0].seat, 'aa', '1951'), false);
  assert.equal(db.markSold(e.id, 'S2', seats[0].row, seats[0].seat, 'aa', '1953'), true);
  assert.equal(db.markSold(e.id, 'S2', seats[0].row, seats[0].seat, 'bb', '1953'), false, 'a sold seat cannot be sold again');
});

test('a listing takes one live quote at a time', () => {
  const db = fresh();
  db.insertListing({ id: 'L1', holder_key: 'h1', event_id: 'E', section: 'H1', row: '1', seat: '1', seller_agent_id: '1953', pay_to: 'w', price: '1', face_value: '1', status: 'open', created_at: new Date().toISOString(), buyer_agent_id: null, payment_tx: null });
  assert.equal(db.reserveListing('L1', 'qa', 60), true);
  assert.equal(db.reserveListing('L1', 'qb', 60), false);
  assert.equal(db.listingReservedFor('L1', 'qa'), true);
  assert.throws(() => db.insertListing({ id: 'L2', holder_key: 'h1', event_id: 'E', section: 'H1', row: '1', seat: '1', seller_agent_id: '1953', pay_to: 'w', price: '1', face_value: '1', status: 'open', created_at: new Date().toISOString(), buyer_agent_id: null, payment_tx: null }), 'one open listing per ticket');
});
