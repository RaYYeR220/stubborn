import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentWalletCanonicalBytes, cis8CanonicalBytes, singleKeyAccountSignatures } from '../src/canonical.ts';
import { badgeOf, base58Decode, base58Encode, parseBadge, tokenIdFromEventHex, tokenIdFromHex, tokenIdToHex } from '../src/codec.ts';
import { AGENT_KEY_BINDING } from '../src/constants.ts';
import { agentKeyFromSecret, ed25519Sign, ed25519Verify, generateAgentKey } from '../src/keys.ts';

const OWNER = '3vTdVrny85CBMMw5zmcEDq2U2MCmNVP3hF4vqZ3vnVFn625hwh';

test('token ids are 8-byte little-endian', () => {
  assert.equal(tokenIdToHex(7), '0700000000000000');
  assert.equal(tokenIdToHex(258n), '0201000000000000');
  assert.equal(tokenIdFromHex('0201000000000000'), 258n);
  assert.throws(() => tokenIdToHex(-1));
  // Mint event of register tx 525ebaa9… as decoded by the SDK's generic CIS-2 parser.
  assert.equal(tokenIdFromEventHex('089e07000000000000'), 1950n);
  assert.equal(tokenIdFromEventHex('9e07000000000000'), 1950n);
});

test('badge encoding matches the registry service', () => {
  // Value returned by the hosted MCP `token_address` for <12802,0> token 7.
  assert.equal(badgeOf(7), 'JyP9U24ZZTgsfLCxJBS7e');
  const parsed = parseBadge('JyP9U24ZZTgsfLCxJBS7e');
  assert.equal(parsed.tokenId, 7n);
  assert.equal(parsed.registry.index, 12802n);
  assert.equal(parseBadge('ccd:4221332d34e1694168c2a0c0b3fd0f27/cis-2:JyP9U24ZZTgsfLCxJBS7e').tokenId, 7n);
  assert.equal(parseBadge('7').badge, 'JyP9U24ZZTgsfLCxJBS7e');
  assert.throws(() => parseBadge('ccd:9dd9ca4d19e9393877d2c44b70f89acb/cis-2:JyP9U24ZZTgsfLCxJBS7e'), /chain/);
});

test('CIS-8 canonical bytes match the registry service', () => {
  // Bytes returned by the hosted MCP `build_cis8_canonical_bytes` for this input.
  const expected =
    '4349532d382f76312f63616e6f6e6963616c80c715acb18708c2a412bd8c8855c46e821507aedf7776918c19172727de68c7' +
    '013200000000000000000000000000004221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796' +
    '27000000736f6c616e613a457457545241425a61597136694d6665594b6f7552753136365655327871613127000000736f6c616e613a' +
    '457457545241425a61597136694d6665594b6f7552753136365655327871613107000000656432353531392000000001010101010101' +
    '010101010101010101010101010101010101010101010101010e000000736f6c616e612d65643235353139';
  const bytes = cis8CanonicalBytes({
    account: OWNER,
    key: { namespace: AGENT_KEY_BINDING.namespace, keyType: 'ed25519', publicKeyHex: '01'.repeat(32) },
    proofScheme: 'solana-ed25519',
  });
  assert.equal(bytes.length, 249);
  assert.equal(Buffer.from(bytes).toString('hex'), expected);
});

test('setAgentWallet message is 162 bytes with the documented layout', () => {
  const msg = agentWalletCanonicalBytes({ tokenId: 7n, owner: OWNER, newWallet: OWNER, nonce: 3n, deadlineMs: 1_800_000_000_000 });
  assert.equal(msg.length, 162);
  const b = Buffer.from(msg);
  assert.equal(b.subarray(0, 26).toString('utf8'), 'CIS-8004/v1/setAgentWallet');
  assert.equal(b.readBigUInt64LE(26), 7n);
  assert.equal(b.readBigUInt64LE(26 + 8 + 64), 3n);
  assert.equal(b.readBigUInt64LE(26 + 8 + 64 + 8), 1_800_000_000_000n);
  assert.equal(b.readBigUInt64LE(26 + 8 + 64 + 16), 12802n);
  assert.equal(b.subarray(130).toString('hex'), '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796');
  // Bytes returned by the hosted MCP `set_agent_wallet_canonical_bytes` for token 7 (nonce 0).
  const remote =
    '4349532d383030342f76312f7365744167656e7457616c6c65740700000000000000744681397c0cf5d91798e612bd5ad65bc285dbef3794a5cb7eff018dde7a51fd' +
    '92ff2ffb3d1bcda7fbf437f5efd6eaf43e6c27225e7ba36751cff5d4740f06b1000000000000000000505c18a3010000023200000000000000000000000000004221' +
    '332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
  const local = agentWalletCanonicalBytes({
    tokenId: 7n,
    owner: '3pxGzQLDuQ7aRy1Jvzz5HPwZ4kJVBstdcbEDkAtYYGCxcZQtyc',
    newWallet: '44V1krwc8YDgGCVug6kmyNGpQSe4b5mbzE3LiTCNvsBGqYsTod',
    nonce: 0n,
    deadlineMs: 1_800_000_000_000,
  });
  assert.equal(Buffer.from(local).toString('hex'), remote);
  const sigs = singleKeyAccountSignatures(new Uint8Array(64));
  assert.deepEqual([...sigs.subarray(0, 5)], [1, 0, 1, 0, 0]);
  assert.equal(sigs.length, 69);
});

test('ed25519 agent key follows RFC 8032 and doubles as a Solana address', () => {
  const k = agentKeyFromSecret('9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60');
  assert.equal(k.publicKeyHex, 'd75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a');
  const sig = ed25519Sign(k.secretKeyHex, new Uint8Array());
  assert.equal(
    Buffer.from(sig).toString('hex'),
    'e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b'
  );
  assert.equal(Buffer.from(base58Decode(k.solanaAddress)).toString('hex'), k.publicKeyHex);
  assert.equal(k.did, `did:ccd:testnet:pkc:${k.publicKeyHex}`);
  const fresh = generateAgentKey();
  assert.ok(ed25519Verify(fresh.publicKeyHex, new Uint8Array([1, 2, 3]), ed25519Sign(fresh.secretKeyHex, new Uint8Array([1, 2, 3]))));
});

test('base58 round-trips, including leading zero bytes', () => {
  const v = Uint8Array.from([0, 0, 1, 2, 255, 7]);
  assert.deepEqual(base58Decode(base58Encode(v)), v);
  assert.equal(base58Encode(Uint8Array.from([0, 0])), '11');
});
