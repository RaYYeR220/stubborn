import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildCardBytes, stubbornCardInput, type StubbornAgentInput } from '../src/card.ts';
import { sha256Hex } from '../src/codec.ts';
import { BADGE_EXTENSION_URI, ERC8004_REGISTRATION_TYPE } from '../src/constants.ts';

const OWNER = '3vTdVrny85CBMMw5zmcEDq2U2MCmNVP3hF4vqZ3vnVFn625hwh';
const WALLET = '44V1krwc8YDgGCVug6kmyNGpQSe4b5mbzE3LiTCNvsBGqYsTod';
const KEY = { solanaAddress: 'FVen3X669xLzsi6N2V91DoiyzHzg1uAgqiT8jZ9nS96Z', did: 'did:ccd:testnet:pkc:' + 'd7'.repeat(32) };

const boxOffice = (over: Partial<StubbornAgentInput> = {}) =>
  stubbornCardInput({ slug: 'boxoffice-agent', role: 'box-office', owner: OWNER, wallet: WALLET, tokenId: 7n, agentKey: KEY, ...over });

test('same input gives byte-identical cards and hashes', () => {
  const a = buildCardBytes(boxOffice());
  const b = buildCardBytes(boxOffice());
  assert.deepEqual(a.bytes, b.bytes);
  assert.equal(a.sha256, b.sha256);
  assert.equal(a.sha256, sha256Hex(a.bytes));
  assert.ok(a.json.endsWith('}\n'));
  // Re-serialising the parsed card reproduces the bytes (no hidden ordering or whitespace drift).
  assert.equal(JSON.stringify(JSON.parse(a.json), null, 2) + '\n', a.json);
});

test('card is an ERC-8004 registration file and an A2A card with the badge extension', () => {
  const { card } = buildCardBytes(boxOffice()) as { card: any };
  assert.deepEqual(Object.keys(card).slice(0, 4), ['type', 'name', 'description', 'version']);
  assert.equal(card.type, ERC8004_REGISTRATION_TYPE);
  assert.equal(card.name, 'Stubborn Box Office');
  assert.deepEqual(
    card.skills.map((s: any) => s.id),
    ['sell-tickets', 'resale', 'gate-pass']
  );
  const ext = card.capabilities.extensions.find((e: any) => e.uri === BADGE_EXTENSION_URI);
  assert.equal(ext.params.tokenAddress, 'ccd:4221332d34e1694168c2a0c0b3fd0f27/cis-2:JyP9U24ZZTgsfLCxJBS7e');
  assert.equal(ext.params.owner.account, `ccd:4221332d34e1694168c2a0c0b3fd0f27:${OWNER}`);
  assert.equal(ext.params.agentWallet, `ccd:4221332d34e1694168c2a0c0b3fd0f27:${WALLET}`);
  assert.deepEqual(ext.params.contracts, {
    cis8004: 'ccd:4221332d34e1694168c2a0c0b3fd0f27:12802.0',
    cis8: 'ccd:4221332d34e1694168c2a0c0b3fd0f27:12801.0',
  });
  assert.equal(ext.params.externalReference.identifier, KEY.solanaAddress);
  assert.equal(ext.params.verification.verifyUrl, 'https://agent-registry-mcp.concordium.com/v1/badge-check/JyP9U24ZZTgsfLCxJBS7e');
  assert.deepEqual(card.registrations, [{ agentId: 7, agentRegistry: 'ccd:4221332d34e1694168c2a0c0b3fd0f27:12802.0' }]);
  assert.ok(card.services.some((s: any) => s.name === 'x402' && s.endpoint.endsWith('/api/x402/tickets')));
  assert.ok(card.services.some((s: any) => s.name === 'DID' && s.endpoint === KEY.did));
  assert.equal(card.x402Support, true);
});

test('pre-mint card carries a null token address and no registrations', () => {
  const { card } = buildCardBytes(boxOffice({ tokenId: null, wallet: undefined })) as { card: any };
  const params = card.capabilities.extensions[0].params;
  assert.equal(params.tokenAddress, null);
  assert.equal(params.agentWallet, undefined);
  assert.equal(params.verification.verifyUrl.endsWith(OWNER), true);
  assert.deepEqual(card.registrations, []);
});

test('any on-chain fact changes the hash', () => {
  const base = buildCardBytes(boxOffice()).sha256;
  assert.notEqual(buildCardBytes(boxOffice({ tokenId: 8n })).sha256, base);
  assert.notEqual(buildCardBytes(boxOffice({ wallet: OWNER })).sha256, base);
  assert.notEqual(buildCardBytes(boxOffice({ baseUrl: 'https://example.org' })).sha256, base);
});

test('fan agent card uses fan skills and the owner name', () => {
  const { card } = buildCardBytes(
    stubbornCardInput({ slug: 'mikkel-agent', role: 'fan', ownerName: 'Mikkel', owner: OWNER, wallet: WALLET, tokenId: 9n, agentKey: KEY })
  ) as { card: any };
  assert.equal(card.name, "Mikkel's ticket agent");
  assert.deepEqual(
    card.skills.map((s: any) => s.id),
    ['buy-tickets', 'list-resale', 'gate-pass']
  );
  assert.ok(!card.services.some((s: any) => s.name === 'x402'));
  assert.equal(card.url, undefined);
});
