/**
 * Race checks against a live box office: an unbound key cannot hold seats, a listing takes one live quote at a
 * time, and two payments for one quote end with one delivery and one refund (never a double sale).
 */
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { buildBasicAccountSigner } from '@concordium/web-sdk';
import { loadAgentSecrets } from '@stubborn/registry';
import { publicKeyOf, signRequest } from '@stubborn/core';
import { x402Fetch } from '@stubborn/x402-ccd';
import { FanAgent, FileStore, newKeyPair } from '../src/index.ts';

const BOX = process.env.BOX_OFFICE_URL ?? 'https://34-88-95-218.sslip.io';
const STATE = process.env.AGENT_STATE_DIR ?? join(process.cwd(), '../../scratch-race');
const mk = (slug: string) => {
  const s = loadAgentSecrets(slug);
  return new FanAgent({ boxOfficeUrl: BOX, agentId: s.tokenId!, key: { secret: s.key.secretKeyHex, public: s.key.publicKeyHex }, wallet: { address: s.wallet!.address, signer: buildBasicAccountSigner(s.wallet!.signKey) }, store: new FileStore(join(STATE, `${slug}.json`)), mandate: { maxPerTicket: 100_000_000n, maxTickets: 20, asset: 'CCD' } });
};
const post = async (path: string, body: unknown, agentId: string, key: { secret: string; public: string }) => {
  const text = JSON.stringify(body);
  const res = await fetch(`${BOX}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...signRequest({ method: 'POST', path, body: text, agentId, key }) }, body: text });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};
const [event] = await mk('sofie-agent').events();

// 1. An unbound key claiming a real agent cannot hold seats.
const junk = randomBytes(32).toString('hex');
const r1 = await post('/api/quotes', { eventId: event.id, section: 'A1', quantity: 4, ticketKeys: [1, 2, 3, 4].map(() => newKeyPair().public) }, '1953', { secret: junk, public: publicKeyOf(junk) });
console.log('1 unbound key holds seats:', r1.status, r1.body.refusal?.code ?? r1.body.error);

// 2. One live quote per listing.
const listings = (await (await fetch(`${BOX}/api/resale/listings`)).json()).listings as { id: string; seller_agent_id: string }[];
const listing = listings.find((l) => l.seller_agent_id !== '1951' && l.seller_agent_id !== '1952');
if (listing) {
  const sofie = loadAgentSecrets('sofie-agent');
  const freja = loadAgentSecrets('teen-agent');
  const a = await post(`/api/resale/listings/${listing.id}/quote`, { ticketKey: newKeyPair().public }, sofie.tokenId!, { secret: sofie.key.secretKeyHex, public: sofie.key.publicKeyHex });
  const b = await post(`/api/resale/listings/${listing.id}/quote`, { ticketKey: newKeyPair().public }, freja.tokenId!, { secret: freja.key.secretKeyHex, public: freja.key.publicKeyHex });
  console.log('2 first quote on listing:', a.status, a.body.id ? 'quoted' : a.body.message, '| second quote:', b.status, b.body.message);
} else console.log('2 skipped: no open listing from #1953');

// 3. Two payments for one quote: one delivery, one refund.
const sofie = loadAgentSecrets('sofie-agent');
const key = { secret: sofie.key.secretKeyHex, public: sofie.key.publicKeyHex };
const tk = newKeyPair();
const q = await post('/api/quotes', { eventId: event.id, section: 'A2', quantity: 1, ticketKeys: [tk.public] }, sofie.tokenId!, key);
if (q.status !== 200) { console.log('3 quote failed', q.body); process.exit(1); }
const agent = mk('sofie-agent');
const pay = () => {
  const path = new URL(q.body.checkout).pathname;
  const f = x402Fetch({ account: sofie.wallet!.address, signer: buildBasicAccountSigner(sofie.wallet!.signKey), maxAmount: { asset: q.body.asset, amount: q.body.amount }, fulfilIdentity: (ext) => agent.proveFan(ext) });
  return f(q.body.checkout, { method: 'POST', headers: { 'content-type': 'application/json', ...signRequest({ method: 'POST', path, body: '{}', agentId: sofie.tokenId!, key }) }, body: '{}' })
    .then(async (r) => ({ status: r.response.status, tx: r.transaction, body: await r.response.json().catch(() => ({})) }))
    .catch((e) => ({ status: 0, tx: undefined, body: { error: (e as Error).message } }));
};
// Sofie's agent needs its Verified Fan credential in this scratch store: copy it from the service state if present.
const results = await Promise.all([pay(), pay()]);
for (const r of results) console.log('3 payment:', r.status, r.body.error ?? (r.body.tickets ? `delivered ${r.body.tickets.length} ticket(s)` : ''), r.body.refundTx ? `refunded ${r.body.refundTx}` : '', r.tx ?? '');
process.exit(0);
