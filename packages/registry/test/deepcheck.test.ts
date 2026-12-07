import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildCardBytes, stubbornCardInput } from '../src/card.ts';
import { badgeOf } from '../src/codec.ts';
import { AGENT_KEY_BINDING, REGISTRY, TRUSTED_MODULE_REFS } from '../src/constants.ts';
import { CHECK, evaluateDeepCheck, formatChecks, summarize, type DeepCheckEvidence } from '../src/deepcheck.ts';
import { agentKeyFromSecret } from '../src/keys.ts';

const OWNER = '3vTdVrny85CBMMw5zmcEDq2U2MCmNVP3hF4vqZ3vnVFn625hwh';
const WALLET = '44V1krwc8YDgGCVug6kmyNGpQSe4b5mbzE3LiTCNvsBGqYsTod';
const KEY = agentKeyFromSecret('9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60');
const TOKEN = 7n;

function goodEvidence(): DeepCheckEvidence {
  const built = buildCardBytes(stubbornCardInput({ slug: 'boxoffice-agent', role: 'box-office', owner: OWNER, wallet: WALLET, tokenId: TOKEN, agentKey: KEY }));
  const cred = (ip: number, validTo = '203612') => ({
    index: 0,
    ipIdentity: ip,
    idpName: ip === 2 ? 'Test IDP (Business)' : 'Test IDP (Personal)',
    kind: ip === 2 ? ('business' as const) : ('personal' as const),
    validTo,
    createdAt: '202612',
    expired: false,
  });
  return {
    input: badgeOf(TOKEN),
    badge: badgeOf(TOKEN),
    tokenId: TOKEN,
    registry: REGISTRY.cis8004,
    blockHash: 'ab'.repeat(32),
    standards: { 'CIS-0': true, 'CIS-2': true, 'CIS-8004': true },
    moduleRefs: { cis8004: TRUSTED_MODULE_REFS.cis8004[0], cis8: TRUSTED_MODULE_REFS.cis8[0] },
    agent: {
      tokenId: TOKEN,
      badge: badgeOf(TOKEN),
      owner: OWNER,
      agentUri: 'https://stubborn-rayyer.vercel.app/agents/boxoffice-agent.json',
      metadataHashHex: built.sha256,
      externalReference: { contract: REGISTRY.cis8, namespace: AGENT_KEY_BINDING.namespace, keyType: 'ed25519', publicKeyHex: KEY.publicKeyHex },
      agentWallet: WALLET,
      status: 'Active',
      metadata: {},
      registeredAt: '2026-12-07T12:00:00Z',
    },
    ownerBalance: 1n,
    card: { url: 'https://stubborn-rayyer.vercel.app/agents/boxoffice-agent.json', status: 200, sha256: built.sha256, bytes: built.bytes.length, json: built.card },
    cis8: {
      owner: OWNER,
      status: 'Active',
      proofScheme: 'solana-ed25519',
      namespace: AGENT_KEY_BINDING.namespace,
      keyType: 'ed25519',
      publicKeyHex: KEY.publicKeyHex,
      metadata: {},
      lastUpdated: '2026-12-07T12:00:00Z',
    },
    wallet: WALLET,
    ownerIdentity: { address: OWNER, exists: true, threshold: 1, credentials: [cred(2)] },
    walletIdentity: { address: WALLET, exists: true, threshold: 1, credentials: [cred(2)] },
    now: new Date('2026-12-07T12:00:00Z'),
  };
}

const byCheck = (checks: { check: string; ok: boolean; detail: string }[]) => Object.fromEntries(checks.map((c) => [c.check, c]));

test('a healthy agent passes every check, in checklist order', () => {
  const checks = evaluateDeepCheck(goodEvidence(), {
    expectHolderKey: KEY.solanaAddress,
    expectPayTo: WALLET,
    expectOwnerKind: 'business',
    requireSeparateWallet: true,
  });
  assert.deepEqual(
    checks.filter((c) => !c.ok),
    []
  );
  assert.deepEqual(
    checks.map((c) => c.check),
    [
      CHECK.registry,
      CHECK.active,
      CHECK.owner,
      CHECK.cardHash,
      CHECK.cardClaims,
      CHECK.cis8,
      CHECK.holderKey,
      CHECK.wallet,
      CHECK.separateWallet,
      CHECK.module,
      CHECK.ownerIdp,
      CHECK.ownerKind,
      CHECK.walletIdp,
    ]
  );
  for (const c of checks) assert.equal(typeof c.detail, 'string');
  const report = summarize(goodEvidence(), checks);
  assert.equal(report.ok, true);
  assert.equal(report.tokenId, '7');
  assert.match(formatChecks(checks), /^PASS {2}/);
});

test('holder key accepts hex, Solana address and did:ccd forms', () => {
  for (const form of [KEY.publicKeyHex, KEY.solanaAddress, KEY.did]) {
    const c = byCheck(evaluateDeepCheck(goodEvidence(), { expectHolderKey: form }))[CHECK.holderKey];
    assert.equal(c.ok, true, form);
  }
  const wrong = byCheck(evaluateDeepCheck(goodEvidence(), { expectHolderKey: '11'.repeat(32) }))[CHECK.holderKey];
  assert.equal(wrong.ok, false);
});

test('each failure is reported on its own check', () => {
  const cases: [string, (ev: DeepCheckEvidence) => void, string, object?][] = [
    ['revoked', (ev) => (ev.agent!.status = 'Revoked'), CHECK.active],
    ['card swapped', (ev) => (ev.card!.sha256 = '00'.repeat(32)), CHECK.cardHash],
    ['card unreachable', (ev) => (ev.card = { url: 'x', status: 404, error: 'HTTP 404' }), CHECK.cardHash],
    ['not the owner on the CIS-2 ledger', (ev) => (ev.ownerBalance = 0n), CHECK.owner],
    ['CIS-8 binding moved to another account', (ev) => (ev.cis8!.owner = WALLET), CHECK.cis8],
    ['CIS-8 binding revoked', (ev) => (ev.cis8!.status = 'Revoked'), CHECK.cis8],
    ['CIS-8 binding gone', (ev) => (ev.cis8 = null), CHECK.cis8],
    ['unknown module', (ev) => (ev.moduleRefs!.cis8004 = 'ff'.repeat(32)), CHECK.module],
    ['untrusted registry', (ev) => (ev.registry = { index: 1n, subindex: 0n }), CHECK.registry],
    ['expired owner identity', (ev) => (ev.ownerIdentity!.credentials[0].expired = true), CHECK.ownerIdp],
    ['wrong pay-to', (ev) => (ev.wallet = OWNER), CHECK.wallet, { expectPayTo: WALLET }],
    ['wallet is the owner', (ev) => (ev.wallet = OWNER), CHECK.separateWallet, { requireSeparateWallet: true }],
    ['personal owner where business expected', (ev) => (ev.ownerIdentity!.credentials[0].kind = 'personal'), CHECK.ownerKind, { expectOwnerKind: 'business' }],
    ['card claims a different owner', (ev) => (ev.card!.json.capabilities.extensions[0].params.owner.account = 'ccd:x:y'), CHECK.cardClaims],
    ['card lacks registrations', (ev) => (ev.card!.json.registrations = []), CHECK.cardClaims],
  ];
  for (const [name, mutate, failing, opts] of cases) {
    const ev = goodEvidence();
    mutate(ev);
    const checks = evaluateDeepCheck(ev, opts ?? {});
    const failed = checks.filter((c) => !c.ok).map((c) => c.check);
    assert.ok(failed.includes(failing), `${name}: expected ${failing} to fail, failed ${JSON.stringify(failed)}`);
    assert.equal(summarize(ev, checks).ok, false, name);
  }
});

test('missing agent short-circuits to failures, never throws', () => {
  const ev = goodEvidence();
  ev.agent = null;
  delete ev.card;
  const checks = evaluateDeepCheck(ev);
  const c = byCheck(checks);
  assert.equal(c[CHECK.active].ok, false);
  assert.equal(c[CHECK.owner].ok, false);
  assert.equal(c[CHECK.cardHash].ok, false);
  assert.equal(c[CHECK.registry].ok, true);
});

test('unparseable badge fails the registry check', () => {
  const checks = evaluateDeepCheck({ input: 'not-a-badge', parseError: 'bad checksum', now: new Date() });
  assert.equal(checks[0].check, CHECK.registry);
  assert.equal(checks[0].ok, false);
  assert.match(checks[0].detail, /bad checksum/);
});
