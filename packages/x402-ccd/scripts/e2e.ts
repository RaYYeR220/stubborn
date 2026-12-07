// End-to-end run on Concordium testnet:
//   facilitator (child process) + demo seller (in process) + paying agent.
//
//   pnpm --filter @stubborn/x402-ccd e2e
//
// Spends 2 test CCD per successful purchase (two purchases: plain and with a
// memo). Every refused case must leave no payment transaction on chain: when
// nothing was signed this is checked by counting signatures; when a payment
// was signed and refused, its would-be hash (sponsor signatures are
// deterministic ed25519) must be unknown to the node. The payer's nonce is
// reported too, but other tools may use the same test account concurrently.

import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { AccountAddress, BlockHash, TransactionHash, buildBasicAccountSigner, isRpcError, type AccountSigner } from '@concordium/web-sdk';
import { Transaction } from '@concordium/web-sdk/transactions';
import { decodePaymentRequiredHeader, decodePaymentSignatureHeader, encodePaymentSignatureHeader } from '@x402/core/http';
import type { PaymentRequired } from '@x402/core/types';
import { TESTNET, explorer, grpc } from '@stubborn/chain';
import { FacilitatorClient, X402ClientError, paywall, preparePayment, x402Fetch, type IdentityRequirement, type X402Env } from '../src/index.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../../..');
const FACILITATOR_PORT = Number(process.env.E2E_FACILITATOR_PORT ?? 4021);
const SELLER_PORT = Number(process.env.E2E_SELLER_PORT ?? 4402);
const FACILITATOR_URL = `http://127.0.0.1:${FACILITATOR_PORT}`;
const SELLER = `http://127.0.0.1:${SELLER_PORT}`;
const PRICE = { asset: 'CCD', amount: '2000000' };

type Persona = { account: { address: string }; signKey: string };
const persona = (name: string): Persona => JSON.parse(fs.readFileSync(path.join(repo, 'secrets', `${name}.json`), 'utf8'));
const sponsor = persona('sponsor');
const boxoffice = persona('boxoffice');
const fan = persona(process.env.E2E_PAYER ?? 'fan-mikkel');
const fanAccount = AccountAddress.fromBase58(fan.account.address);
const node = grpc();

/** The payer's signer, counting how often it is asked to sign. */
let signatures = 0;
const baseSigner = buildBasicAccountSigner(fan.signKey);
const fanSigner: AccountSigner = {
  getSignatureCount: () => baseSigner.getSignatureCount(),
  sign: (digest) => {
    signatures++;
    return baseSigner.sign(digest);
  },
};

/** Hash the payment would have on chain once the facilitator co-signs it. */
async function wouldBeTxHash(paymentHeader: string): Promise<string> {
  const { payload } = decodePaymentSignatureHeader(paymentHeader);
  const signable = Transaction.signableFromJSON((payload as { signedTransaction: unknown }).signedTransaction);
  const sponsored = await Transaction.sponsor(signable as Parameters<typeof Transaction.sponsor>[0], buildBasicAccountSigner(sponsor.signKey));
  // V1 hash = sha256 of the whole block item (see services/facilitator/src/submission.ts).
  return createHash('sha256').update(Transaction.serializeBlockItem(Transaction.finalize(sponsored))).digest('hex');
}

async function unknownToNode(hash: string): Promise<boolean> {
  try {
    await node.getBlockItemStatus(TransactionHash.fromHexString(hash));
    return false;
  } catch (error) {
    if (isRpcError(error) && error.code === 'NOT_FOUND') return true;
    throw error;
  }
}

const checks: { name: string; ok: boolean; detail?: unknown }[] = [];
function check(name: string, ok: boolean, detail?: unknown) {
  checks.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail === undefined ? '' : `  ${JSON.stringify(detail, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))}`}`);
}

const nonceOf = async () => (await node.getNextAccountNonce(fanAccount)).nonce;

// ---------------------------------------------------------------- facilitator

const facilitatorLogs: Record<string, unknown>[] = [];
function startFacilitator(): ChildProcess {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/main.ts'], {
    cwd: path.join(repo, 'services/facilitator'),
    env: {
      ...process.env,
      PORT: String(FACILITATOR_PORT),
      HOST: '127.0.0.1',
      SPONSOR_SECRETS: path.join(repo, 'secrets/sponsor.json'),
      ALLOWED_PAY_TO: boxoffice.account.address,
      LOG_LEVEL: 'debug',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let buffer = '';
  child.stdout!.on('data', (chunk: Buffer) => {
    buffer += chunk.toString();
    let i;
    while ((i = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, i);
      buffer = buffer.slice(i + 1);
      try {
        const entry = JSON.parse(line);
        facilitatorLogs.push(entry);
        if (entry.msg !== 'finalization.poll') console.log(`  [facilitator] ${line}`);
      } catch {
        console.log(`  [facilitator] ${line}`);
      }
    }
  });
  child.stderr!.on('data', (chunk: Buffer) => process.stderr.write(`  [facilitator:err] ${chunk}`));
  return child;
}

async function waitForHealth(timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${FACILITATOR_URL}/health`);
      if (res.ok) return;
    } catch {
      // not up yet
    }
    await sleep(500);
  }
  throw new Error('facilitator did not become healthy');
}

// ---------------------------------------------------------------- seller

function identity(ttlSeconds: number): IdentityRequirement {
  return {
    requirement: {
      statements: [{ type: 'AttributeInSet', attributeTag: 'membership', set: ['verified-fan'] }],
      registries: [{ standard: 'CIS-4', network: TESTNET.caip2 }],
    },
    // Stand-in verifier: the presentation "ok" is a valid Verified Fan proof.
    verify: async (presentation, challenge, ctx) =>
      presentation === 'ok'
        ? { ok: true, claims: { verifiedFan: true, challenge, payer: ctx.payer } }
        : { ok: false, reason: 'presentation_rejected' },
    challengeTtlSeconds: ttlSeconds,
  };
}

function startSeller() {
  const facilitator = new FacilitatorClient({ url: FACILITATOR_URL });
  const app = new Hono<X402Env>();
  const ticket = (c: any) => c.json({ ticket: `T-${Date.now()}`, x402: c.get('x402') });
  const common = { facilitator, facilitatorUrl: FACILITATOR_URL, network: TESTNET.caip2 as `${string}:${string}`, payTo: boxoffice.account.address, price: PRICE };
  app.get('/demo/ticket', paywall({ ...common, description: 'Demo match ticket', identity: identity(120) }), ticket);
  app.get('/demo/ticket-quick', paywall({ ...common, description: 'Demo ticket, 3 s challenge', identity: identity(3) }), ticket);
  return serve({ fetch: app.fetch, port: SELLER_PORT, hostname: '127.0.0.1', serverOptions: { maxHeaderSize: 64 * 1024 } });
}

// ---------------------------------------------------------------- chain facts

async function settledFacts(txHash: string) {
  const status = await node.getBlockItemStatus(TransactionHash.fromHexString(txHash));
  if (status.status !== 'finalized') return { status: status.status };
  const blockHash = status.outcome.blockHash;
  const summary = status.outcome.summary as any;
  const parent = (await node.getBlockInfo(blockHash)).blockParent;
  const delta = async (address: string) => {
    const acc = AccountAddress.fromBase58(address);
    const [before, after] = await Promise.all([node.getAccountInfo(acc, parent), node.getAccountInfo(acc, blockHash)]);
    return after.accountAmount.microCcdAmount - before.accountAmount.microCcdAmount;
  };
  const [payerDelta, sponsorDelta, sellerDelta] = await Promise.all([delta(fan.account.address), delta(sponsor.account.address), delta(boxoffice.account.address)]);
  return {
    status: 'finalized',
    block: BlockHash.toHexString(blockHash),
    type: summary.transactionType as string,
    sender: AccountAddress.toBase58(summary.sender),
    payerCost: summary.cost as bigint,
    sponsor: summary.sponsor ? AccountAddress.toBase58(summary.sponsor.sponsor) : undefined,
    sponsorCost: summary.sponsor?.cost?.microCcdAmount as bigint | undefined,
    energy: summary.energyCost?.value as bigint | undefined,
    transferTo: summary.transfer ? AccountAddress.toBase58(summary.transfer.to) : undefined,
    transferAmount: summary.transfer?.amount?.microCcdAmount as bigint | undefined,
    memoHex: summary.memo?.memo as string | undefined,
    payerDelta,
    sponsorDelta,
    sellerDelta,
  };
}

function decodeCborText(hex: string): string | undefined {
  const b = Buffer.from(hex, 'hex');
  const major = b[0] >> 5;
  const info = b[0] & 0x1f;
  if (major !== 3) return undefined;
  if (info < 24) return b.subarray(1, 1 + info).toString('utf8');
  if (info === 24) return b.subarray(2, 2 + b[1]).toString('utf8');
  return undefined;
}

// ---------------------------------------------------------------- run

/** fetch that remembers the last 402 quote and the last payment header it sent. */
function recordingFetch() {
  const seen: { paymentRequired?: PaymentRequired; paymentHeader?: string } = {};
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    const header = req.headers.get('payment-signature');
    if (header) seen.paymentHeader = header;
    const res = await fetch(req);
    const pr = res.headers.get('payment-required');
    if (res.status === 402 && pr && !header) seen.paymentRequired = decodePaymentRequiredHeader(pr);
    return res;
  }) as typeof fetch;
  return { impl, seen };
}

async function purchase(label: string, memo?: string) {
  const rec = recordingFetch();
  const pay = x402Fetch({
    account: fanAccount,
    signer: fanSigner,
    maxAmount: PRICE,
    fulfilIdentity: async () => 'ok',
    fetch: rec.impl,
  });
  const result = await pay(`${SELLER}/demo/ticket`, undefined, memo ? { memo } : undefined);
  const body = await result.response.json();
  check(`${label}: 200 with ticket`, result.response.status === 200 && result.paid, { status: result.response.status, error: body.error });
  if (!result.transaction) throw new Error(`${label}: no transaction`);
  // Validates the method used below to prove refused payments never hit the chain.
  check(`${label}: locally derived tx hash matches the settled one`, (await wouldBeTxHash(rec.seen.paymentHeader!)) === result.transaction);
  const facts = await settledFacts(result.transaction);
  check(`${label}: tx finalized`, facts.status === 'finalized', { tx: result.transaction, explorer: explorer.tx(result.transaction) });
  if (facts.status !== 'finalized') return { result, body, facts, rec };
  check(`${label}: payer debited exactly 2 CCD`, facts.payerDelta === -2_000_000n, { payerDelta: facts.payerDelta, payerCost: facts.payerCost });
  // The seller account may be busy with other transactions in the same block, so its
  // credit is read from the transfer event; the block balance delta is reported as is.
  check(`${label}: seller credited 2 CCD`, facts.transferTo === boxoffice.account.address && facts.transferAmount === 2_000_000n, {
    transferTo: facts.transferTo,
    transferAmount: facts.transferAmount,
    sellerBlockDelta: facts.sellerDelta,
  });
  check(`${label}: fee paid by sponsor`, facts.sponsor === sponsor.account.address && facts.payerCost === 0n && facts.sponsorDelta === -(facts.sponsorCost ?? -1n), {
    sponsorCost: facts.sponsorCost,
    sponsorDelta: facts.sponsorDelta,
    energy: facts.energy,
  });
  return { result, body, facts, rec };
}

async function main() {
  console.log(`payer ${fan.account.address}\nseller ${boxoffice.account.address}\nsponsor ${sponsor.account.address}\n`);
  const child = startFacilitator();
  let seller: ReturnType<typeof serve> | undefined;
  const out: Record<string, unknown> = {};
  try {
    await waitForHealth();
    seller = startSeller();

    // 1. happy path
    const a = await purchase('purchase');
    out.purchase = {
      tx: a.result.transaction,
      explorer: a.result.explorerUrl,
      block: (a.facts as any).block,
      sponsorCost: (a.facts as any).sponsorCost,
      server: a.body.x402?.timings,
      client: a.result.timings,
      claims: a.body.x402?.claims,
    };

    // 2. with an order memo
    const orderId = `order:E2E-${Date.now()}`;
    const b = await purchase('memo purchase', orderId);
    const memo = (b.facts as any).memoHex ? decodeCborText((b.facts as any).memoHex) : undefined;
    check('memo purchase: on-chain transferWithMemo carries the order id', (b.facts as any).type === 'transferWithMemo' && memo === orderId, { type: (b.facts as any).type, memo });
    out.memoPurchase = { tx: b.result.transaction, explorer: b.result.explorerUrl, memo, server: b.body.x402?.timings, client: b.result.timings };

    // 3. identity rejected: no transaction leaves the seller
    {
      const before = await nonceOf();
      const rec = recordingFetch();
      const pay = x402Fetch({ account: fanAccount, signer: fanSigner, maxAmount: PRICE, fulfilIdentity: async () => 'not-a-fan', fetch: rec.impl });
      const r = await pay(`${SELLER}/demo/ticket`);
      const body = await r.response.json();
      await sleep(3_000);
      const hash = await wouldBeTxHash(rec.seen.paymentHeader!);
      const after = await nonceOf();
      check('identity rejected: 403 credential_proof_rejected', r.response.status === 403 && body.error === 'credential_proof_rejected', body);
      check('identity rejected: signed payment never reached the chain', await unknownToNode(hash), { wouldBeTx: hash, nonceBefore: before.value, nonceAfter: after.value });
    }

    // 4. price above the agent's cap: refused before signing
    {
      const before = await nonceOf();
      const signedBefore = signatures;
      const pay = x402Fetch({ account: fanAccount, signer: fanSigner, maxAmount: { asset: 'CCD', amount: '1000000' }, fulfilIdentity: async () => 'ok' });
      let code: string | undefined;
      try {
        await pay(`${SELLER}/demo/ticket`);
      } catch (e) {
        code = e instanceof X402ClientError ? e.code : String(e);
      }
      const after = await nonceOf();
      check('over cap: client refuses with amount_exceeds_max', code === 'amount_exceeds_max', { code });
      check('over cap: nothing signed', signatures === signedBefore, { nonceBefore: before.value, nonceAfter: after.value });
    }

    // 5. replays
    {
      const before = await nonceOf();
      const exact = await fetch(`${SELLER}/demo/ticket`, { headers: { 'PAYMENT-SIGNATURE': a.rec.seen.paymentHeader! } });
      const exactBody = await exact.json();
      check('replayed payment header: refused', exact.status === 402 && exactBody.error === 'credential_challenge_replayed', { status: exact.status, error: exactBody.error });

      // A freshly signed, valid payment that reuses the already redeemed challenge.
      const fresh = await preparePayment({
        paymentRequired: a.rec.seen.paymentRequired!,
        payer: { account: fanAccount, signer: fanSigner },
        network: TESTNET.caip2 as `${string}:${string}`,
        maxAmount: PRICE,
        fulfilIdentity: async () => 'ok',
      });
      const res = await fetch(`${SELLER}/demo/ticket`, { headers: { 'PAYMENT-SIGNATURE': encodePaymentSignatureHeader(fresh.payload) } });
      const body = await res.json();
      const after = await nonceOf();
      check('replayed challenge with a fresh signed payment: refused', res.status === 402 && body.error === 'credential_challenge_replayed', { status: res.status, error: body.error });
      await sleep(3_000);
      const hash = await wouldBeTxHash(encodePaymentSignatureHeader(fresh.payload));
      check('replayed challenge: fresh signed payment never reached the chain', await unknownToNode(hash), { wouldBeTx: hash, nonceBefore: before.value, nonceAfter: after.value });
    }

    // 6. expired challenge
    {
      const before = await nonceOf();
      const quote = await fetch(`${SELLER}/demo/ticket-quick`);
      const quotedAt = Date.now();
      const paymentRequired = decodePaymentRequiredHeader(quote.headers.get('payment-required')!);
      await quote.body?.cancel();
      await sleep(4_000);
      // A client that ignores expiry (or has a slow clock) still gets refused by the seller.
      const late = await preparePayment({
        paymentRequired,
        payer: { account: fanAccount, signer: fanSigner },
        network: TESTNET.caip2 as `${string}:${string}`,
        maxAmount: PRICE,
        fulfilIdentity: async () => 'ok',
        now: () => quotedAt,
      });
      const res = await fetch(`${SELLER}/demo/ticket-quick`, { headers: { 'PAYMENT-SIGNATURE': encodePaymentSignatureHeader(late.payload) } });
      const body = await res.json();
      check('expired challenge: seller refuses', res.status === 402 && body.error === 'credential_challenge_expired', { status: res.status, error: body.error });
      const lateHash = await wouldBeTxHash(encodePaymentSignatureHeader(late.payload));

      // Our own client notices first and never signs.
      const pay = x402Fetch({
        account: fanAccount,
        signer: fanSigner,
        maxAmount: PRICE,
        fulfilIdentity: async () => {
          await sleep(4_000);
          return 'ok';
        },
      });
      const signedBefore = signatures;
      let code: string | undefined;
      try {
        await pay(`${SELLER}/demo/ticket-quick`);
      } catch (e) {
        code = e instanceof X402ClientError ? e.code : String(e);
      }
      const after = await nonceOf();
      check('expired challenge: client refuses before signing', code === 'credential_challenge_expired' && signatures === signedBefore, { code });
      check('expired challenge: late signed payment never reached the chain', await unknownToNode(lateHash), { wouldBeTx: lateHash, nonceBefore: before.value, nonceAfter: after.value });
    }

    const polls = facilitatorLogs.filter((l) => l.msg === 'finalization.poll');
    out.finalizationPolls = { total: polls.length, notFound: polls.filter((l) => l.reason === 'NOT_FOUND').length };
    out.facilitatorSettles = facilitatorLogs.filter((l) => l.msg === 'settle' || l.msg === 'verify').map((l) => ({ msg: l.msg, ms: l.ms, ok: l.isValid ?? l.success }));
  } finally {
    seller?.close();
    child.kill();
  }

  const failed = checks.filter((c) => !c.ok);
  console.log('\n' + JSON.stringify({ ...out, passed: checks.length - failed.length, failed: failed.map((f) => f.name) }, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2));
  process.exit(failed.length === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
