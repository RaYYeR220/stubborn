/**
 * Starts the box office: loads its keys, opens its book, warms the credential verifier, serves HTTP, and anchors
 * the receipt log on chain every few minutes.
 */
import { serve } from '@hono/node-server';
import { CCD, demoEvents, TESTNET_POLICY, type Asset } from '@stubborn/core';
import { warmUpVerifier } from '@stubborn/chain/presentation';
import { STUBBORN_REGISTRIES } from '@stubborn/chain/credentials';
import { buildBasicAccountSigner } from '@concordium/web-sdk';
import { gatherEvidence, loadAgentSecrets, loadPersona, SECRETS_DIR } from '@stubborn/registry';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BoxOfficeDb } from './db.ts';
import { Office } from './office.ts';
import { RegistryAgents } from './agents.ts';
import { createApp } from './app.ts';

const env = (k: string, d?: string) => {
  const v = process.env[k] ?? d;
  if (v === undefined) throw new Error(`missing env ${k}`);
  return v;
};

const port = Number(env('PORT', '8787'));
const publicUrl = env('PUBLIC_URL', `http://localhost:${port}`).replace(/\/+$/, '');
const facilitatorUrl = env('FACILITATOR_URL', 'http://localhost:4021').replace(/\/+$/, '');
const dbPath = env('DB_PATH', join(process.cwd(), 'data', 'box-office.db'));

// Settlement asset: CCD by default, or a protocol-level token (e.g. EURR) given as id:decimals:symbol.
const asset: Asset = process.env.ASSET ? (([id, dec, sym]) => ({ id, decimals: Number(dec), symbol: sym ?? id }))(process.env.ASSET.split(':')) : CCD;

const owner = loadPersona('boxoffice');
const agent = loadAgentSecrets('boxoffice-agent');
const issuer = JSON.parse(readFileSync(join(SECRETS_DIR, 'issuer.json'), 'utf8')) as { secret: string; public: string };
if (!agent.wallet) throw new Error('box office agent has no payment wallet');

const db = new BoxOfficeDb(dbPath);
const office = new Office({
  db,
  events: demoEvents(asset, new Date(env('EVENTS_ANCHOR_DATE', '2026-12-07T00:00:00Z'))),
  policy: TESTNET_POLICY,
  issuerAccount: { address: owner.account.address, signer: buildBasicAccountSigner(owner.signKey) },
  issuerKey: issuer,
  receiptKey: { secret: agent.key.secretKeyHex, public: agent.key.publicKeyHex },
  boxOffice: { agentId: agent.tokenId!, wallet: agent.wallet.address, walletSender: { address: agent.wallet.address, signer: buildBasicAccountSigner(agent.wallet.signKey) } },
  agents: new RegistryAgents(),
  homeCountries: env('HOME_COUNTRIES', 'DK').split(','),
  publicUrl,
});

const app = createApp(office, { facilitatorUrl, publicUrl, boxOfficeBadge: agent.badge! });

await warmUpVerifier([STUBBORN_REGISTRIES.verifiedFan, STUBBORN_REGISTRIES.ticket]).catch((e) => console.error('verifier warm-up failed', e));
// Warm the registry reads (contract facts, identities) so the first purchase is as fast as the rest.
await Promise.all(['1950', '1951', '1952', '1953'].map((id) => gatherEvidence(id).catch(() => undefined)));

serve({ fetch: app.fetch, port, hostname: env('HOST', '0.0.0.0'), serverOptions: { maxHeaderSize: 256 * 1024 } }, () => {
  console.log(JSON.stringify({ level: 'info', msg: 'box office listening', port, publicUrl, facilitatorUrl, asset: asset.id, agent: agent.tokenId }));
});

// Anchor the receipt log: one Merkle root per batch, at most every few minutes.
const anchorEveryMs = Number(env('ANCHOR_EVERY_MS', '180000'));
let anchoring = false;
setInterval(async () => {
  if (anchoring) return;
  anchoring = true;
  try {
    const a = await office.anchorPending();
    if (a) console.log(JSON.stringify({ level: 'info', msg: 'anchored receipts', ...a }));
    const refunded = await office.retryFailedRefunds();
    if (refunded) console.log(JSON.stringify({ level: 'info', msg: 'retried refunds', refunded }));
  } catch (e) {
    console.error(JSON.stringify({ level: 'error', msg: 'anchoring failed', error: (e as Error).message }));
  } finally {
    anchoring = false;
  }
}, anchorEveryMs).unref();
