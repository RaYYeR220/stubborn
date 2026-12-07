import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';

import {
    InvalidAttributeError,
    attributesFromStored,
    attributesToJson,
    attributesToStored,
    newHolderKey,
    normalizeAttributes,
    signCredential,
    verifyCredentialSignature,
} from '../src/index.ts';

const global = JSON.parse(fs.readFileSync(new URL('./fixtures/testnet-global.json', import.meta.url), 'utf8'));
const registry = { index: 4242n, subindex: 0n };

test('holder keys are fresh 32-byte ed25519 pairs', () => {
    const a = newHolderKey();
    const b = newHolderKey();
    assert.match(a.secret, /^[0-9a-f]{64}$/);
    assert.match(a.public, /^[0-9a-f]{64}$/);
    assert.notEqual(a.public, b.public);
});

test('attributes normalise numbers and dates and reject what Web3 ID cannot hold', () => {
    const v = normalizeAttributes({ n: 7, big: 2n ** 63n, s: 'DEN-SWE-0412', d: new Date('2026-12-07T10:00:00Z') });
    assert.equal(v.n, 7n);
    assert.deepEqual(v.d, { type: 'date-time', timestamp: '2026-12-07T10:00:00.000Z' });
    assert.equal(attributesToJson({ n: 7n, s: 'x' }), '{"n":7,"s":"x"}');
    assert.deepEqual(attributesFromStored(JSON.parse(JSON.stringify(attributesToStored(v)))), v);
    assert.throws(() => normalizeAttributes({ s: 'x'.repeat(32) }), InvalidAttributeError);
    assert.throws(() => normalizeAttributes({ n: -1 }), InvalidAttributeError);
    assert.throws(() => normalizeAttributes({ n: 1.5 }), InvalidAttributeError);
    assert.throws(() => normalizeAttributes({ n: 2n ** 64n }), InvalidAttributeError);
});

test('issuer signature binds holder, registry and values', () => {
    const issuer = newHolderKey();
    const holder = newHolderKey();
    const signed = signCredential({
        global,
        holderId: holder.public,
        registry,
        issuerKey: issuer.secret,
        values: { fanId: 'Ab3dEf7hJk9mNp2q', adult: 1, homeFan: 0, agentId: 12, memberSince: new Date('2026-01-01T00:00:00Z') },
    });
    assert.deepEqual(Object.keys(signed.randomness).sort(), ['adult', 'agentId', 'fanId', 'homeFan', 'memberSince']);
    assert.match(signed.signature, /^[0-9a-f]{128}$/);

    const base = { global, holderId: holder.public, registry, ...signed, issuerPublicKey: issuer.public };
    assert.equal(verifyCredentialSignature(base), true);
    assert.equal(verifyCredentialSignature({ ...base, issuerPublicKey: holder.public }), false, 'other issuer');
    assert.equal(verifyCredentialSignature({ ...base, holderId: issuer.public }), false, 'other holder');
    assert.equal(verifyCredentialSignature({ ...base, registry: { index: 4243n, subindex: 0n } }), false, 'other registry');
    assert.equal(verifyCredentialSignature({ ...base, values: { ...signed.values, adult: 0n } }), false, 'tampered value');
});

test('signing rejects malformed keys', () => {
    const holder = newHolderKey();
    assert.throws(() => signCredential({ global, holderId: 'xyz', registry, issuerKey: holder.secret, values: { a: 1 } }));
    assert.throws(() => signCredential({ global, holderId: holder.public, registry, issuerKey: '00', values: { a: 1 } }));
    assert.throws(() => signCredential({ global, holderId: holder.public, registry, issuerKey: holder.secret, values: {} }));
});
