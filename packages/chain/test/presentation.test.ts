// Offline tests for the credential layer: statements, challenges, provability, schema files and a full
// issue -> prove -> verify round trip against public data supplied directly (no chain access).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';

import { CIS4, StatementTypes } from '@concordium/web-sdk';
import { newHolderKey, newKeyPair, signCredential } from '@stubborn/issuer';

import { CREDENTIAL_TYPES, publicSchemaFiles, subjectSchema, ticketValues, verifiedFanValues } from '../src/credentials.ts';
import {
    type AttributeStatementBuilder,
    InvalidChallengeError,
    type VerifyOptions,
    UnprovableStatementError,
    assertChallenge,
    canonicalStatement,
    challengeFor,
    missingStatements,
    newChallenge,
    presentCredential,
    unprovableStatements,
    verifyPresentationWithPublicData,
    web3Statement,
} from '../src/presentation.ts';

const global = JSON.parse(fs.readFileSync(new URL('../../issuer/test/fixtures/testnet-global.json', import.meta.url), 'utf8'));
const fanRegistry = { index: 101n, subindex: 0n };
const ticketRegistry = { index: 102n, subindex: 0n };
const MAX_U64 = 2n ** 64n - 1n;
const fanSpec = (b: AttributeStatementBuilder) => b.addRange('adult', 1n, MAX_U64).addMembership('homeFan', [1n]).revealAttribute('fanId');

function issueFan(adult: 0 | 1, homeFan: 0 | 1 = 1) {
    const issuer = newKeyPair();
    const holder = newHolderKey();
    const values = verifiedFanValues({ fanId: 'Ab3dEf7hJk9mNp2q', adult, homeFan, agentId: 7n, memberSince: new Date('2026-12-01T12:00:00Z') });
    const signed = signCredential({ global, holderId: holder.public, registry: fanRegistry, values, issuerKey: issuer.secret });
    return { issuer, holder, held: { registry: fanRegistry, holder, credentialType: CREDENTIAL_TYPES.verifiedFan, ...signed } };
}

const active = (issuerPk: string) => [{ status: CIS4.CredentialStatus.Active, inputs: { type: 'web3' as const, issuerPk } }];

test('web3 statements carry the registry qualifier and validate against the schema', () => {
    const s = web3Statement(fanRegistry, fanSpec, subjectSchema('verifiedFan'));
    assert.equal(s.idQualifier.type, 'sci');
    assert.equal(s.idQualifier.issuers[0].index, 101n);
    assert.deepEqual(
        s.statement.map((x) => [x.type, x.attributeTag]),
        [
            [StatementTypes.AttributeInRange, 'adult'],
            [StatementTypes.AttributeInSet, 'homeFan'],
            [StatementTypes.RevealAttribute, 'fanId'],
        ]
    );
    // Statements as data build the same thing as the builder callback.
    assert.deepEqual(web3Statement(fanRegistry, s.statement).statement, s.statement);
    assert.throws(() => web3Statement(fanRegistry, (b) => b.revealAttribute('nope'), subjectSchema('verifiedFan')), /Unknown attributeTag/);
    assert.throws(() => web3Statement(fanRegistry, (b) => b.addRange('adult', 5n, 1n), subjectSchema('verifiedFan')), /Upper bound/);
});

test('challenges are 32 bytes of hex', () => {
    assertChallenge(newChallenge());
    assert.notEqual(newChallenge(), newChallenge());
    assert.equal(challengeFor('gate', 'DEN-SWE-0412', '1'), challengeFor('gate', 'DEN-SWE-0412', '1'));
    assert.notEqual(challengeFor('gate', 'DEN-SWE-0412', '1'), challengeFor('gate', 'DEN-SWE-0412', '2'));
    for (const bad of ['', 'ab', 'z'.repeat(64), 'AA'.repeat(32), 42]) assert.throws(() => assertChallenge(bad), InvalidChallengeError);
});

test('unprovable statements are reported before proving', async () => {
    const { held } = issueFan(0);
    const s = web3Statement(fanRegistry, fanSpec).statement;
    assert.deepEqual(unprovableStatements(s, held.values).map((x) => x.attributeTag), ['adult']);
    await assert.rejects(
        presentCredential({ ...held, statements: fanSpec, challenge: newChallenge(), global }),
        (e: unknown) => e instanceof UnprovableStatementError && e.failing.length === 1 && e.failing[0].statement.attributeTag === 'adult'
    );
    // A membership statement that does not hold would abort the prover outright.
    const homeless = issueFan(1, 0).held;
    await assert.rejects(presentCredential({ ...homeless, statements: fanSpec, challenge: newChallenge(), global }), UnprovableStatementError);
    await assert.rejects(presentCredential({ ...homeless, statements: fanSpec, challenge: 'not-a-challenge', global }), InvalidChallengeError);
});

test('issue, prove and verify round trip; verifier enforces challenge, trust, status and statements', async () => {
    const { issuer, held } = issueFan(1);
    const challenge = newChallenge();
    const required = [web3Statement(fanRegistry, fanSpec)];
    const vp = await presentCredential({ ...held, statements: fanSpec, challenge, global });
    const opts: VerifyOptions = { expectedChallenge: challenge, trustedRegistries: [fanRegistry], required };

    const ok = verifyPresentationWithPublicData(vp.toString(), active(issuer.public), global, opts);
    assert.equal(ok.ok, true, ok.ok ? '' : ok.reason);
    assert.equal(ok.credentials[0].revealed.fanId, 'Ab3dEf7hJk9mNp2q');
    assert.equal(ok.credentials[0].holder, held.holder.public);
    assert.equal(Object.keys(ok.credentials[0].revealed).length, 1, 'only fanId is revealed');

    const verdict = (o: Partial<VerifyOptions>, data = active(issuer.public)) => {
        const r = verifyPresentationWithPublicData(vp, data, global, { ...opts, ...o });
        return r.ok ? 'ok' : r.code;
    };
    assert.equal(verdict({ expectedChallenge: newChallenge() }), 'wrong-challenge');
    assert.equal(verdict({ expectedChallenge: [newChallenge(), challenge] }), 'ok');
    assert.equal(verdict({ trustedRegistries: [ticketRegistry] }), 'untrusted-issuer');
    assert.equal(verdict({}, [{ status: CIS4.CredentialStatus.Revoked, inputs: { type: 'web3', issuerPk: issuer.public } }]), 'not-active');
    assert.equal(verdict({}, active(newKeyPair().public)), 'invalid-proof');
    const stricter = [web3Statement(fanRegistry, (b) => b.addRange('adult', 1n, MAX_U64).revealAttribute('agentId'))];
    assert.equal(verdict({ required: stricter }), 'missing-statement');
});

test('required statements match on content, not on encoding', () => {
    const a = web3Statement(ticketRegistry, (b) => b.addRange('faceValue', 0n, 100n).addMembership('zone', ['home', 'family'])).statement;
    const b = web3Statement(ticketRegistry, (x) => x.addMembership('zone', ['family', 'home']).addRange('faceValue', 0n, 100n)).statement;
    assert.deepEqual(a.map(canonicalStatement).sort(), b.map(canonicalStatement).sort());
    const credential = { id: 'x', kind: 'web3' as const, registry: ticketRegistry, status: 'Active' as const, holder: 'x', revealed: {}, statement: b };
    assert.equal(missingStatements([{ idQualifier: { type: 'sci', issuers: [ticketRegistry] }, statement: a }] as never, [credential]).length, 0);
    assert.equal(missingStatements([{ idQualifier: { type: 'sci', issuers: [fanRegistry] }, statement: a }] as never, [credential]).length, 1);
});

test('ticket attributes are complete and fit Web3 ID limits', () => {
    const v = ticketValues({ eventId: 'DEN-SWE-0412', section: 'S2', row: '7', seat: '14', zone: 'side', faceValue: 49_500_000n, currency: 'CCD', tier: 'centre' });
    assert.equal(v.faceValue, 49_500_000n);
    assert.throws(() => ticketValues({ eventId: 'x' } as never), /missing/);
    assert.throws(() => verifiedFanValues({ fanId: 'short', adult: 1, homeFan: 1, agentId: 1, memberSince: new Date() }), /fanId/);
});

test('published schema files match the definitions', () => {
    for (const [name, content] of Object.entries(publicSchemaFiles())) {
        const file = new URL(`../../../apps/web/public/schemas/${name}`, import.meta.url);
        assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), content, `${name} is stale: run pnpm --filter @stubborn/chain schemas`);
    }
});
