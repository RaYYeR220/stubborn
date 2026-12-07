import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccountAddress, BlockHash, CcdAmount, RpcError, TransactionHash } from '@concordium/web-sdk';
import type { BlockItemStatus } from '@concordium/web-sdk';
import { pollUntilFinalized, readFinalizedPayment, TransactionRejectedError } from '../src/finalization.ts';
import { normalizeSettleResult, withReliableSettlement } from '../src/facilitator.ts';
import { createLogger } from '../src/log.ts';

const TX = 'a'.repeat(64);
const HASH = TransactionHash.fromHexString(TX);
const BLOCK = BlockHash.fromHexString('b'.repeat(64));
const address = (fill: number) => AccountAddress.toBase58(AccountAddress.fromBuffer(new Uint8Array(32).fill(fill).buffer));
const PAYER = address(1);
const SELLER = address(2);
const SPONSOR = address(3);
const quiet = createLogger({}, { write: () => {} });

function finalizedTransfer(): BlockItemStatus {
  return {
    status: 'finalized',
    outcome: {
      blockHash: BLOCK,
      summary: {
        type: 'accountTransaction',
        transactionType: 'transfer',
        sender: AccountAddress.fromBase58(PAYER),
        cost: 0n,
        sponsor: { sponsor: AccountAddress.fromBase58(SPONSOR), cost: CcdAmount.fromMicroCcd(2_300n) },
        transfer: { tag: 'Transferred', amount: CcdAmount.fromMicroCcd(2_000_000n), to: AccountAddress.fromBase58(SELLER) },
      },
    },
  } as unknown as BlockItemStatus;
}

/** Fake clock: `sleep` advances time instead of waiting. */
function fakeClock() {
  let t = 0;
  return { now: () => t, sleep: async (ms: number) => void (t += ms) };
}

function scripted(steps: Array<BlockItemStatus | Error>) {
  let i = 0;
  const source = {
    calls: 0,
    async sendTransaction(): Promise<TransactionHash.Type> {
      throw new Error('not used');
    },
    async getBlockItemStatus() {
      source.calls += 1;
      const step = steps[Math.min(i++, steps.length - 1)];
      if (step instanceof Error) throw step;
      return step;
    },
  };
  return source;
}

test('NOT_FOUND right after submission is retried until the transaction finalizes', async () => {
  const source = scripted([new RpcError('transaction not found.', 'NOT_FOUND'), new RpcError('transaction not found.', 'NOT_FOUND'), finalizedTransfer()]);
  const result = await pollUntilFinalized(source, HASH, { timeoutMs: 10_000, ...fakeClock() });
  assert.equal(result.kind, 'finalized');
  assert.equal(result.attempts, 3);
});

test('transient transport errors are retried too', async () => {
  const source = scripted([new RpcError('unavailable', 'UNAVAILABLE'), { status: 'received' } as BlockItemStatus, finalizedTransfer()]);
  const result = await pollUntilFinalized(source, HASH, { timeoutMs: 10_000, ...fakeClock() });
  assert.equal(result.kind, 'finalized');
});

test('a transaction never seen before the deadline reports the last error', async () => {
  const source = scripted([new RpcError('transaction not found.', 'NOT_FOUND')]);
  const result = await pollUntilFinalized(source, HASH, { timeoutMs: 5_000, ...fakeClock() });
  assert.equal(result.kind, 'deadline');
  assert.equal(result.kind === 'deadline' && result.status, undefined);
  assert.equal(result.kind === 'deadline' && result.lastError, 'NOT_FOUND');
  assert.ok(source.calls > 3);
});

test('a committed but not finalized transaction is returned as such at the deadline', async () => {
  const source = scripted([{ status: 'committed', outcomes: [] } as unknown as BlockItemStatus]);
  const result = await pollUntilFinalized(source, HASH, { timeoutMs: 3_000, ...fakeClock() });
  assert.equal(result.kind, 'deadline');
  assert.equal(result.kind === 'deadline' && result.status?.status, 'committed');
});

test('a non-retryable error fails immediately', async () => {
  const source = scripted([new RpcError('bad hash', 'INVALID_ARGUMENT')]);
  await assert.rejects(pollUntilFinalized(source, HASH, { timeoutMs: 10_000, ...fakeClock() }), /bad hash/);
  assert.equal(source.calls, 1);
});

test('backoff grows and is capped', async () => {
  const delays: number[] = [];
  const source = scripted([new RpcError('nf', 'NOT_FOUND')]);
  await pollUntilFinalized(source, HASH, {
    timeoutMs: 20_000,
    initialDelayMs: 250,
    maxDelayMs: 2_000,
    ...fakeClock(),
    onRetry: ({ delayMs }) => delays.push(delayMs),
  });
  assert.equal(delays[0], 250);
  assert.ok(delays[1] > delays[0]);
  assert.ok(Math.max(...delays) <= 2_000);
});

test('readFinalizedPayment extracts recipient, amount and who paid the fee', () => {
  const payment = readFinalizedPayment(TX, finalizedTransfer() as Extract<BlockItemStatus, { status: 'finalized' }>);
  assert.equal(payment.sender, PAYER);
  assert.equal(payment.recipient, SELLER);
  assert.equal(payment.amount, '2000000');
  assert.equal(payment.asset, 'CCD');
  assert.equal(payment.sponsor, SPONSOR);
  assert.equal(payment.sponsorCost, 2_300n);
  assert.equal(payment.senderCost, 0n);
});

test('readFinalizedPayment raises on an on-chain rejection', () => {
  const failed = {
    status: 'finalized',
    outcome: {
      blockHash: BLOCK,
      summary: { type: 'accountTransaction', transactionType: 'failed', sender: AccountAddress.fromBase58(PAYER), cost: 0n, rejectReason: { tag: 'AmountTooLarge' } },
    },
  } as unknown as Extract<BlockItemStatus, { status: 'finalized' }>;
  assert.throws(() => readFinalizedPayment(TX, failed), TransactionRejectedError);
});

test('the wrapped signer answers the scheme in its expected shapes', async () => {
  const base = { waitForFinalization: async () => assert.fail('stock wait must not be used') } as any;

  const ok = withReliableSettlement(base, scripted([new RpcError('nf', 'NOT_FOUND'), finalizedTransfer()]), quiet, 5_000);
  const info = await ok.waitForFinalization(TX, 5_000);
  assert.deepEqual(info, { txHash: TX, status: 'finalized', sender: PAYER, recipient: SELLER, amount: '2000000', asset: 'CCD' });

  const committed = withReliableSettlement(base, scripted([{ status: 'committed', outcomes: [] } as unknown as BlockItemStatus]), quiet, 300);
  assert.equal((await committed.waitForFinalization(TX, 300)).status, 'committed');

  const unseen = withReliableSettlement(base, scripted([new RpcError('nf', 'NOT_FOUND')]), quiet, 300);
  await assert.rejects(unseen.waitForFinalization(TX, 300), /finalization_unconfirmed/);
});

test('settle outcomes that may still finalize become settlement_pending; on-chain rejection does not', () => {
  const network = 'ccd:4221332d34e1694168c2a0c0b3fd0f27' as const;
  const pending = normalizeSettleResult({
    success: false,
    network,
    transaction: TX,
    errorReason: 'finalization_failed: finalization_unconfirmed: NOT_FOUND after 60000ms',
  });
  assert.equal(pending.errorReason, 'settlement_pending');
  assert.equal(pending.transaction, TX);

  assert.equal(normalizeSettleResult({ success: false, network, transaction: TX, errorReason: 'finalization_timeout' }).errorReason, 'settlement_pending');
  assert.equal(normalizeSettleResult({ success: false, network, transaction: '', errorReason: 'finalization_timeout' }).errorReason, 'finalization_timeout');
  assert.equal(
    normalizeSettleResult({ success: false, network, transaction: TX, errorReason: 'finalization_failed: transaction_rejected_on_chain: AmountTooLarge' }).errorReason,
    'invalid_transaction_state',
  );
});
