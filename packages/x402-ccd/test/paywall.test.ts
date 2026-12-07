// Seller middleware against a scripted facilitator: no chain access.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { AccountAddress } from '@concordium/web-sdk';
import { decodePaymentRequiredHeader, decodePaymentResponseHeader, encodePaymentSignatureHeader } from '@x402/core/http';
import type { PaymentPayload, PaymentRequired } from '@x402/core/types';
import { CREDENTIAL_PROOF, bindingFor, deriveChallenge, type CredentialProofExtension } from '../src/extension.ts';
import { paywall, type PaywallOptions, type X402Env } from '../src/paywall.ts';
import { x402Fetch } from '../src/client.ts';
import { X402ClientError } from '../src/errors.ts';

const NETWORK = 'ccd:4221332d34e1694168c2a0c0b3fd0f27' as const;
const address = (fill: number) => AccountAddress.toBase58(AccountAddress.fromBuffer(new Uint8Array(32).fill(fill).buffer));
const SELLER = address(2);
const SPONSOR = address(3);
const PAYER = address(1);
const TX = 'f'.repeat(64);
const URL_ = 'http://shop.test/demo/ticket';

function fakeFacilitator(over: { verify?: object; settle?: object; down?: boolean } = {}) {
  const calls = { supported: 0, verify: 0, settle: 0, bodies: [] as any[] };
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (over.down) throw new TypeError('fetch failed');
    if (url.endsWith('/supported')) {
      calls.supported++;
      return Response.json({ kinds: [{ x402Version: 2, scheme: 'exact', network: NETWORK, extra: { feePayer: SPONSOR } }], extensions: [], signers: {} });
    }
    const body = JSON.parse(String(init?.body));
    calls.bodies.push(body);
    if (url.endsWith('/verify')) {
      calls.verify++;
      return Response.json(over.verify ?? { isValid: true, payer: PAYER });
    }
    calls.settle++;
    return Response.json(over.settle ?? { success: true, transaction: TX, network: NETWORK, payer: PAYER });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

function shop(fac: ReturnType<typeof fakeFacilitator>, verify: NonNullable<PaywallOptions['identity']>['verify'] = async (p) => ({ ok: p === 'ok', reason: 'not_a_fan', claims: { fan: true } })) {
  const app = new Hono<X402Env>();
  app.get(
    '/demo/ticket',
    paywall({
      facilitatorUrl: 'http://facilitator.test',
      fetch: fac.fetchImpl,
      network: NETWORK,
      payTo: SELLER,
      price: { asset: 'CCD', amount: '2000000' },
      description: 'Demo ticket',
      identity: { requirement: { statements: [{ attribute: 'fan', proven: true }], registries: ['cis4:<1,0>'] }, verify },
    }),
    (c) => c.json({ ticket: 'T-1', paid: c.get('x402') }),
  );
  return app;
}

async function quote(app: Hono<X402Env>): Promise<PaymentRequired> {
  const res = await app.request(URL_);
  assert.equal(res.status, 402);
  return decodePaymentRequiredHeader(res.headers.get('payment-required')!);
}

function pay(pr: PaymentRequired, presentation: unknown, txSeed = 'a'): PaymentPayload {
  const ext = pr.extensions![CREDENTIAL_PROOF] as CredentialProofExtension;
  return {
    x402Version: 2,
    resource: pr.resource,
    accepted: pr.accepts[0],
    payload: { signedTransaction: { header: { sender: PAYER }, seed: txSeed } },
    extensions: { [CREDENTIAL_PROOF]: { ...ext, info: { ...ext.info, presentation } } },
  };
}

const send = (app: Hono<X402Env>, p: PaymentPayload | string) =>
  app.request(URL_, { headers: { 'PAYMENT-SIGNATURE': typeof p === 'string' ? p : encodePaymentSignatureHeader(p) } });

test('unpaid request gets a v2 PaymentRequired with a bound, single-use challenge', async () => {
  const fac = fakeFacilitator();
  const app = shop(fac);
  const res = await app.request(URL_);
  assert.equal(res.status, 402);
  const header = decodePaymentRequiredHeader(res.headers.get('payment-required')!);
  assert.deepEqual(await res.json(), header);
  assert.equal(header.x402Version, 2);
  assert.deepEqual(header.accepts, [
    { scheme: 'exact', network: NETWORK, amount: '2000000', asset: 'CCD', payTo: SELLER, maxTimeoutSeconds: 60, extra: { feePayer: SPONSOR, paymentFlow: 'upfront' } },
  ]);
  const ext = header.extensions![CREDENTIAL_PROOF] as CredentialProofExtension;
  assert.equal(ext.info.version, 1);
  assert.equal(ext.info.binding, 'request');
  assert.deepEqual(ext.info.registries, ['cis4:<1,0>']);
  assert.equal(ext.info.challenge, deriveChallenge(bindingFor(header.accepts[0], URL_, ext.info.nonce, ext.info.expiresAt)));
  assert.ok(ext.schema);
});

test('happy path: verify, identity, settle, then the handler sees payer, tx and claims', async () => {
  const fac = fakeFacilitator();
  const app = shop(fac);
  const res = await send(app, pay(await quote(app), 'ok'));
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.paid.payer, PAYER);
  assert.equal(body.paid.transaction, TX);
  assert.deepEqual(body.paid.claims, { fan: true });
  assert.equal(body.paid.explorerUrl, `https://ccdexplorer.io/testnet/transaction/${TX}`);
  assert.equal(decodePaymentResponseHeader(res.headers.get('payment-response')!).transaction, TX);
  assert.equal(fac.calls.settle, 1);
  for (const forwarded of fac.calls.bodies) {
    assert.equal(forwarded.paymentPayload.extensions, undefined, 'presentation is not forwarded to the facilitator');
  }
});

test('a rejected presentation is refused with 403 and nothing is settled', async () => {
  const fac = fakeFacilitator();
  const app = shop(fac);
  const res = await send(app, pay(await quote(app), 'nope'));
  assert.equal(res.status, 403);
  assert.deepEqual(await res.json(), { error: 'credential_proof_rejected', reason: 'not_a_fan' });
  assert.equal(fac.calls.settle, 0);
});

test('a verifier that throws or hangs fails closed', async () => {
  for (const verify of [async () => { throw new Error('node down'); }, () => new Promise<never>(() => {})]) {
    const fac = fakeFacilitator();
    const app = new Hono<X402Env>();
    app.get(
      '/demo/ticket',
      paywall({
        facilitatorUrl: 'http://f.test',
        fetch: fac.fetchImpl,
        network: NETWORK,
        payTo: SELLER,
        price: { asset: 'CCD', amount: '2000000' },
        identity: { requirement: { statements: {} }, verify: verify as any, verifyTimeoutMs: 50 },
      }),
      (c) => c.text('should not run'),
    );
    const res = await send(app, pay(await quote(app), 'ok'));
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error, 'credential_verification_unavailable');
    assert.equal(fac.calls.settle, 0);
  }
});

test('a redeemed challenge cannot be used again, even with a fresh transaction', async () => {
  const fac = fakeFacilitator();
  const app = shop(fac);
  const pr = await quote(app);
  assert.equal((await send(app, pay(pr, 'ok', 'a'))).status, 200);
  const replay = await send(app, pay(pr, 'ok', 'b'));
  assert.equal(replay.status, 402);
  assert.equal((await replay.json()).error, 'credential_challenge_replayed');
  assert.ok(replay.headers.get('payment-required'), 'a fresh challenge comes with the refusal');
  assert.equal(fac.calls.settle, 1);
});

test('the exact same payment header is refused the second time', async () => {
  const fac = fakeFacilitator();
  const app = shop(fac);
  const header = encodePaymentSignatureHeader(pay(await quote(app), 'ok'));
  assert.equal((await send(app, header)).status, 200);
  const again = await send(app, header);
  assert.equal(again.status, 402);
  assert.equal((await again.json()).error, 'credential_challenge_replayed');

  // Without an identity requirement the signed payment itself is the replay key.
  const plain = new Hono<X402Env>();
  plain.get(
    '/demo/ticket',
    paywall({ facilitatorUrl: 'http://f.test', fetch: fac.fetchImpl, network: NETWORK, payTo: SELLER, price: { asset: 'CCD', amount: '2000000' } }),
    (c) => c.json({ ok: true }),
  );
  const res = await plain.request(URL_);
  const pr = decodePaymentRequiredHeader(res.headers.get('payment-required')!);
  assert.equal(pr.extensions, undefined);
  const plainHeader = encodePaymentSignatureHeader({ x402Version: 2, resource: pr.resource, accepted: pr.accepts[0], payload: { signedTransaction: { n: 1 } } });
  assert.equal((await send(plain as any, plainHeader)).status, 200);
  assert.equal((await send(plain as any, plainHeader)).status, 409);
  assert.equal(fac.calls.settle, 2);
});

test('missing proof, forged challenge and changed price are refused before the facilitator is asked', async () => {
  const fac = fakeFacilitator();
  const app = shop(fac);

  const noProof = { ...pay(await quote(app), 'ok') };
  delete noProof.extensions;
  assert.equal((await (await send(app, noProof)).json()).error, 'credential_proof_required');

  const forged = pay(await quote(app), 'ok');
  (forged.extensions![CREDENTIAL_PROOF] as CredentialProofExtension).info.challenge = '0'.repeat(64);
  assert.equal((await (await send(app, forged)).json()).error, 'credential_challenge_mismatch');

  const cheaper = pay(await quote(app), 'ok');
  cheaper.accepted = { ...cheaper.accepted, amount: '1' };
  assert.equal((await (await send(app, cheaper)).json()).error, 'accepted_requirements_mismatch');

  assert.equal(fac.calls.verify, 0);
  assert.equal(fac.calls.settle, 0);
});

test('facilitator verdicts and outages never reach the handler', async () => {
  const invalid = fakeFacilitator({ verify: { isValid: false, invalidReason: 'preflight_insufficient_funds', payer: PAYER } });
  let app = shop(invalid);
  let res = await send(app, pay(await quote(app), 'ok'));
  assert.equal(res.status, 402);
  assert.equal((await res.json()).error, 'preflight_insufficient_funds');

  const pending = fakeFacilitator({ settle: { success: false, errorReason: 'settlement_pending', transaction: TX, network: NETWORK, payer: PAYER } });
  app = shop(pending);
  res = await send(app, pay(await quote(app), 'ok'));
  assert.equal(res.status, 402);
  assert.deepEqual(await res.json(), { x402Version: 2, error: 'settlement_pending', transaction: TX, network: NETWORK });
  assert.equal(decodePaymentResponseHeader(res.headers.get('payment-response')!).transaction, TX);

  const down = fakeFacilitator({ down: true });
  res = await shop(down).request(URL_);
  assert.equal(res.status, 503);
  assert.equal((await res.json()).error, 'facilitator_unavailable');
});

test('client refuses to pay above its cap and never signs', async () => {
  const fac = fakeFacilitator();
  const app = shop(fac);
  let proved = 0;
  const client = x402Fetch({
    account: PAYER,
    signer: { sign: async () => assert.fail('must not sign'), getSignatureCount: () => 1n } as any,
    maxAmount: { asset: 'CCD', amount: '1000000' },
    fulfilIdentity: async () => {
      proved++;
      return 'ok';
    },
    fetch: ((input: any, init?: any) => app.request(input, init)) as typeof fetch,
  });
  await assert.rejects(client(URL_), (e: unknown) => e instanceof X402ClientError && e.code === 'amount_exceeds_max');
  assert.equal(proved, 0, 'no proof is produced for a payment it will not make');
});

test('client will not prove for a challenge that is not bound to the quoted payment', async () => {
  const fac = fakeFacilitator();
  const app = shop(fac);
  const tampering = (async (input: any, init?: any) => {
    const res = await app.request(input, init);
    if (res.status !== 402) return res;
    const pr = decodePaymentRequiredHeader(res.headers.get('payment-required')!);
    pr.accepts[0] = { ...pr.accepts[0], payTo: address(9) };
    const { encodePaymentRequiredHeader } = await import('@x402/core/http');
    return new Response('{}', { status: 402, headers: { 'payment-required': encodePaymentRequiredHeader(pr) } });
  }) as typeof fetch;
  let proved = 0;
  const client = x402Fetch({
    account: PAYER,
    signer: {} as any,
    maxAmount: { asset: 'CCD', amount: '5000000' },
    fulfilIdentity: async () => (proved++, 'ok'),
    fetch: tampering,
  });
  await assert.rejects(client(URL_), (e: unknown) => e instanceof X402ClientError && e.code === 'credential_challenge_unbound');
  assert.equal(proved, 0);
});

test('client without a prover refuses an identity-gated sale', async () => {
  const app = shop(fakeFacilitator());
  const client = x402Fetch({
    account: PAYER,
    signer: {} as any,
    maxAmount: { asset: 'CCD', amount: '5000000' },
    fetch: ((input: any, init?: any) => app.request(input, init)) as typeof fetch,
  });
  await assert.rejects(client(URL_), (e: unknown) => e instanceof X402ClientError && e.code === 'credential_proof_unsupported');
});

test('payTo and the proof requirement can be resolved per request and are used consistently', async () => {
  const fac = fakeFacilitator();
  const AGENT = address(7);
  const quotes: Record<string, { payTo: string; statements: unknown }> = {
    q1: { payTo: SELLER, statements: [{ attribute: 'fan' }] },
    q2: { payTo: AGENT, statements: [{ attribute: 'fan' }, { attribute: 'age', gte: 18 }] },
    bad: { payTo: 'not-an-account', statements: [] },
  };
  const resolved: string[] = [];
  const app = new Hono<X402Env>();
  app.post(
    '/api/quotes/:id/checkout',
    paywall({
      facilitatorUrl: 'http://f.test',
      fetch: fac.fetchImpl,
      network: NETWORK,
      payTo: (c) => (resolved.push(c.req.param('id')!), quotes[c.req.param('id')!].payTo),
      price: { asset: 'CCD', amount: '2000000' },
      identity: {
        requirement: async (c) => ({ statements: quotes[c.req.param('id')!].statements, registries: ['cis4:<1,0>'] }),
        verify: async (p) => ({ ok: p === 'ok' }),
      },
    }),
    (c) => c.json({ paidTo: c.get('x402').payTo }),
  );
  const url = (id: string) => `http://shop.test/api/quotes/${id}/checkout`;
  const quoteFor = async (id: string) => decodePaymentRequiredHeader((await app.request(url(id), { method: 'POST' })).headers.get('payment-required')!);

  const pr1 = await quoteFor('q1');
  const pr2 = await quoteFor('q2');
  assert.equal(pr1.accepts[0].payTo, SELLER);
  assert.equal(pr2.accepts[0].payTo, AGENT);
  const ext2 = pr2.extensions![CREDENTIAL_PROOF] as CredentialProofExtension;
  assert.deepEqual(ext2.info.statements, quotes.q2.statements);
  assert.equal(ext2.info.challenge, deriveChallenge(bindingFor(pr2.accepts[0], url('q2'), ext2.info.nonce, ext2.info.expiresAt)));

  // A payment quoted for q1 cannot be spent on q2's checkout.
  const wrong = await app.request(url('q2'), { method: 'POST', headers: { 'PAYMENT-SIGNATURE': encodePaymentSignatureHeader(pay(pr1, 'ok', 'x')) } });
  assert.equal((await wrong.json()).error, 'accepted_requirements_mismatch');

  const res = await app.request(url('q2'), { method: 'POST', headers: { 'PAYMENT-SIGNATURE': encodePaymentSignatureHeader(pay(pr2, 'ok', 'y')) } });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { paidTo: AGENT });
  assert.equal(fac.calls.bodies.at(-1).paymentRequirements.payTo, AGENT, 'settled to the resolved account');

  const bad = await app.request(url('bad'), { method: 'POST' });
  assert.equal(bad.status, 500);
  assert.equal((await bad.json()).error, 'paywall_misconfigured');
  assert.deepEqual(resolved, ['q1', 'q2', 'q2', 'q2', 'bad'], 'payTo resolved exactly once per request');
});
