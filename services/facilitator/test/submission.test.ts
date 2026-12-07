import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { AccountAddress, CcdAmount, RpcError, SequenceNumber, TransactionExpiry, TransactionHash, buildBasicAccountSigner } from '@concordium/web-sdk';
import { Transaction } from '@concordium/web-sdk/transactions';
import { classifySubmitError, submitIdempotently, transactionHashOf } from '../src/submission.ts';

const address = (fill: number) => AccountAddress.fromBuffer(new Uint8Array(32).fill(fill).buffer);

/** A real sponsored V1 transfer, signed offline by throwaway keys. */
async function signedPayment(): Promise<Transaction.Finalized> {
  const built = Transaction.transfer({ toAddress: address(2), amount: CcdAmount.fromMicroCcd(2_000_000n) })
    .addMetadata({ sender: address(1), nonce: SequenceNumber.create(7), expiry: TransactionExpiry.futureMinutes(5) })
    .addSponsor(address(3))
    .build();
  const bySender = await Transaction.sign(built as Transaction.Signable, buildBasicAccountSigner(randomBytes(32).toString('hex')));
  const sponsored = await Transaction.sponsor(bySender as any, buildBasicAccountSigner(randomBytes(32).toString('hex')));
  return Transaction.finalize(sponsored);
}

const noSleep = async () => {};

function sender(steps: Array<'ok' | Error>) {
  let i = 0;
  const s = {
    calls: 0,
    async sendTransaction(tx: Transaction.Finalized) {
      s.calls++;
      const step = steps[Math.min(i++, steps.length - 1)];
      if (step instanceof Error) throw step;
      return TransactionHash.fromHexString(transactionHashOf(tx));
    },
  };
  return s;
}

test('submission errors are classified by what they imply about the node', () => {
  assert.equal(classifySubmitError(new RpcError('Duplicate transaction.', 'ALREADY_EXISTS')), 'duplicate');
  assert.equal(classifySubmitError(new RpcError('Received HTTP status code 502', 'UNAVAILABLE')), 'transient');
  assert.equal(classifySubmitError(new Error('Received HTTP status code 502')), 'transient');
  assert.equal(classifySubmitError(new RpcError('nonce too low', 'INVALID_ARGUMENT')), 'rejected');
});

test('a transport error is retried and the locally computed hash is returned', async () => {
  const tx = await signedPayment();
  const s = sender([new RpcError('Received HTTP status code 502', 'UNAVAILABLE'), 'ok']);
  const result = await submitIdempotently(s, tx, { sleep: noSleep });
  assert.deepEqual({ ...result, lastError: undefined }, { hash: transactionHashOf(tx), outcome: 'accepted', attempts: 2, lastError: undefined });
});

test('a duplicate means the node already has it', async () => {
  const tx = await signedPayment();
  const result = await submitIdempotently(sender([new RpcError('Duplicate transaction.', 'ALREADY_EXISTS')]), tx, { sleep: noSleep });
  assert.equal(result.outcome, 'duplicate');
  assert.equal(result.hash, transactionHashOf(tx));
});

test('a definitive rejection is thrown, not retried', async () => {
  const tx = await signedPayment();
  const s = sender([new RpcError('nonce too low', 'INVALID_ARGUMENT')]);
  await assert.rejects(submitIdempotently(s, tx, { sleep: noSleep }), /nonce too low/);
  assert.equal(s.calls, 1);
});

test('the V1 hash covers the whole block item, kind byte included', async () => {
  const tx = await signedPayment();
  const { createHash } = await import('node:crypto');
  assert.equal(transactionHashOf(tx), createHash('sha256').update(Transaction.serializeBlockItem(tx)).digest('hex'));
  assert.equal(Transaction.serializeBlockItem(tx)[0], 3);
});

test('if the node reports a different hash, the node wins', async () => {
  const tx = await signedPayment();
  const other = 'c'.repeat(64);
  const result = await submitIdempotently({ sendTransaction: async () => TransactionHash.fromHexString(other) }, tx, { sleep: noSleep });
  assert.equal(result.hash, other);
  assert.equal(result.localHash, transactionHashOf(tx));
});

test('when every attempt fails in transit the hash still comes back as ambiguous', async () => {
  const tx = await signedPayment();
  const s = sender([new Error('Received HTTP status code 502')]);
  const result = await submitIdempotently(s, tx, { attempts: 3, sleep: noSleep });
  assert.equal(result.outcome, 'ambiguous');
  assert.equal(result.hash, transactionHashOf(tx));
  assert.equal(s.calls, 3);
});
