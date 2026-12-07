// End-to-end run of the credential layer on Concordium testnet.
//
//  1. Ensure the two permanent registries exist (StubbornVerifiedFan, StubbornTicket), issuer = box office.
//  2. Issue a Verified Fan credential to a fresh holder key; present adult >= 1, homeFan in {1}, reveal fanId;
//     verify locally and with the hosted verifier.
//  3. Revoke it as issuer; show that verification now fails with status Revoked.
//  4. Issue a Ticket credential; present eventId, section, seat against a gate challenge; verify.
//  5. Return the ticket with the holder's own key (holder revocation) and confirm the status.
//
// Usage: pnpm --filter @stubborn/chain e2e:cis4
// Reads secrets/boxoffice.json and secrets/fan-mikkel.json; writes secrets/issuer.json (once),
// secrets/registries.json (once, then reused) and secrets/cis4-e2e-last.json (each run).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { type AccountStatementBuild, type AtomicStatementV2, StatementTypes } from '@concordium/web-sdk';
import { newHolderKey, newKeyPair, signCredential, verifyCredentialSignature } from '@stubborn/issuer';

import {
    type RegistryAddress,
    type Sender,
    credentialStatus,
    initRegistry,
    registerCredential,
    registryInfo,
    revokeAsHolder,
    revokeAsIssuer,
} from '../src/cis4.ts';
import { CREDENTIAL_TYPES, type CredentialKind, credentialUrls, newFanId, subjectSchema, ticketValues, verifiedFanValues } from '../src/credentials.ts';
import { explorer } from '../src/network.ts';
import {
    type AttributeStatementBuilder,
    UnprovableStatementError,
    accountStatement,
    challengeFor,
    createPresentation,
    cryptoParams,
    newChallenge,
    presentAccountCredential,
    presentCredential,
    verifyPresentationOnChain,
    verifyWithHostedVerifier,
    warmUpVerifier,
    web3Statement,
} from '../src/presentation.ts';

const MAX_U64 = 2n ** 64n - 1n;
const SECRETS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../secrets');
const secretPath = (name: string) => path.join(SECRETS, name);
const readJson = (name: string) => JSON.parse(fs.readFileSync(secretPath(name), 'utf8'));
const writeJson = (name: string, v: unknown) =>
    fs.writeFileSync(secretPath(name), JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x), 2) + '\n');

const t0 = Date.now();
const timings: Record<string, number> = {};
async function step<T>(name: string, fn: () => Promise<T> | T): Promise<T> {
    const start = Date.now();
    const out = await fn();
    timings[name] = Date.now() - start;
    console.log(`  ${name.padEnd(28)} ${(timings[name] / 1000).toFixed(2)}s`);
    return out;
}
function expect(cond: unknown, what: string): asserts cond {
    if (!cond) throw new Error(`E2E check failed: ${what}`);
    console.log(`  ok  ${what}`);
}

// ---------------------------------------------------------------- accounts and keys

const boxoffice = readJson('boxoffice.json');
const issuerAccount: Sender = { address: boxoffice.account.address, signKey: boxoffice.signKey };
const mikkel = readJson('fan-mikkel.json');
const relay: Sender = { address: mikkel.account.address, signKey: mikkel.signKey };

let issuerKey: { secret: string; public: string };
if (fs.existsSync(secretPath('issuer.json'))) {
    issuerKey = readJson('issuer.json');
} else {
    const k = newKeyPair();
    issuerKey = k;
    writeJson('issuer.json', {
        purpose: 'Box office commitment-signing key (CIS-4 issuer key of the Stubborn registries)',
        createdAt: new Date().toISOString(),
        ...k,
    });
    console.log(`new issuer key ${k.public} saved to secrets/issuer.json`);
}

// ---------------------------------------------------------------- registries

type RegistryRecord = {
    index: string;
    subindex: string;
    credentialType: string;
    schemaUrl: string;
    metadataUrl: string;
    credentialMetadataUrl: string;
    initTx: string;
    explorer: string;
};
type RegistriesFile = { network: 'testnet'; issuerAccount: string; issuerPublicKey: string; verifiedFan?: RegistryRecord; ticket?: RegistryRecord };

const registries: RegistriesFile = fs.existsSync(secretPath('registries.json'))
    ? readJson('registries.json')
    : { network: 'testnet', issuerAccount: issuerAccount.address, issuerPublicKey: issuerKey.public };
if (registries.issuerPublicKey !== issuerKey.public) throw new Error('secrets/registries.json was created with a different issuer key');

const addr = (r: RegistryRecord): RegistryAddress => ({ index: BigInt(r.index), subindex: BigInt(r.subindex) });

async function ensureRegistry(kind: CredentialKind): Promise<RegistryAddress> {
    const existing = registries[kind];
    const urls = credentialUrls(kind);
    if (existing) {
        const info = await registryInfo(addr(existing));
        expect(info.issuerKey === issuerKey.public && info.credentialType === CREDENTIAL_TYPES[kind], `${kind} registry ${existing.index}:${existing.subindex} on chain matches`);
        return addr(existing);
    }
    const res = await step(`init ${kind} registry`, () =>
        initRegistry({
            issuerAccount,
            issuerPubKey: issuerKey.public,
            credentialType: CREDENTIAL_TYPES[kind],
            schemaUrl: urls.schema,
            metadataUrl: urls.issuerMetadata,
        })
    );
    registries[kind] = {
        index: res.registry.index.toString(),
        subindex: res.registry.subindex.toString(),
        credentialType: CREDENTIAL_TYPES[kind],
        schemaUrl: urls.schema,
        metadataUrl: urls.issuerMetadata,
        credentialMetadataUrl: urls.credentialMetadata,
        initTx: res.txHash,
        explorer: explorer.instance(res.registry.index, res.registry.subindex),
    };
    writeJson('registries.json', registries);
    console.log(`  ${kind} registry ${res.registry.index}:${res.registry.subindex}  tx ${res.txHash}`);
    return res.registry;
}

console.log('registries');
const fanRegistry = await ensureRegistry('verifiedFan');
const ticketRegistry = await ensureRegistry('ticket');
const trust = { trustedRegistries: [fanRegistry, ticketRegistry], trustedIdps: [0, 2] };
const global = await cryptoParams();
await step('verifier warm-up', () => warmUpVerifier([fanRegistry, ticketRegistry]));

// ---------------------------------------------------------------- identity proof (verify once)

console.log('identity proof from the fan’s account credential');
const idSpec = (b: AccountStatementBuild) => b.addMinimumAge(18).addMembership('countryOfResidence', ['DK']);
const idChallenge = challengeFor('stubborn-verify:v1', mikkel.account.address, newChallenge());
const idVp = await step('identity: prove', () => presentAccountCredential({ persona: mikkel, statements: idSpec, challenge: idChallenge, global }));
const idLocal = await step('identity: verify (local)', () =>
    verifyPresentationOnChain(idVp, { expectedChallenge: idChallenge, required: [accountStatement(mikkel.identityProviderIndex, idSpec)], ...trust })
);
expect(idLocal.ok, `adult Danish resident proven without revealing anything (${idLocal.ok ? '' : idLocal.reason})`);
const idHosted = await step('identity: verify (hosted)', () => verifyWithHostedVerifier(idVp));
expect(idHosted.ok, `hosted verifier accepts the identity proof (HTTP ${idHosted.status})`);
const teen = readJson('fan-teen.json');
try {
    await presentAccountCredential({ persona: teen, statements: idSpec, challenge: newChallenge(), global });
    expect(false, 'teen must not be able to prove 18+');
} catch (e) {
    expect(e instanceof UnprovableStatementError, `teen cannot prove 18+ (${(e as Error).message})`);
}

// ---------------------------------------------------------------- verified fan

console.log('verified fan');
const fanHolder = newHolderKey();
const fanValues = verifiedFanValues({ fanId: newFanId(), adult: 1, homeFan: 1, agentId: 7n, memberSince: new Date() });
const fanCred = await step('fan: sign commitments', () =>
    signCredential({ global, holderId: fanHolder.public, registry: fanRegistry, values: fanValues, issuerKey: issuerKey.secret })
);
expect(
    verifyCredentialSignature({ global, holderId: fanHolder.public, registry: fanRegistry, ...fanCred, issuerPublicKey: issuerKey.public }),
    'issuer signature verifies for the holder'
);
const fanIssue = await step('fan: register on chain', () =>
    registerCredential({
        registry: fanRegistry,
        issuerAccount,
        holderPubKey: fanHolder.public,
        validFrom: new Date(Date.now() - 60_000),
        validUntil: new Date(Date.now() + 365 * 24 * 3600_000),
        metadataUrl: credentialUrls('verifiedFan').credentialMetadata,
        holderRevocable: true,
    })
);
console.log(`  issued ${fanIssue.txHash}`);
expect((await credentialStatus(fanRegistry, fanHolder.public)) === 'Active', 'fan credential is Active');

const fanSpec = (b: AttributeStatementBuilder) =>
    b.addRange('adult', 1n, MAX_U64).addMembership('homeFan', [1n]).revealAttribute('fanId');
const fanRequired = [web3Statement(fanRegistry, fanSpec, subjectSchema('verifiedFan'))];
const fanChallenge = newChallenge();
const fanHeld = { registry: fanRegistry, holder: fanHolder, values: fanCred.values, randomness: fanCred.randomness, signature: fanCred.signature, credentialType: CREDENTIAL_TYPES.verifiedFan };

const fanVp = await step('fan: prove', () =>
    presentCredential({ ...fanHeld, statements: fanSpec, schema: subjectSchema('verifiedFan'), challenge: fanChallenge, global })
);
const fanLocal = await step('fan: verify (local)', () =>
    verifyPresentationOnChain(fanVp, { expectedChallenge: fanChallenge, required: fanRequired, ...trust })
);
expect(fanLocal.ok, `local verification ok (${fanLocal.ok ? '' : fanLocal.reason})`);
expect(fanLocal.credentials[0].revealed.fanId === fanValues.fanId, `revealed fanId ${String(fanLocal.credentials[0].revealed.fanId)}`);
const fanHosted = await step('fan: verify (hosted)', () => verifyWithHostedVerifier(fanVp));
expect(fanHosted.ok, `hosted verifier accepts (HTTP ${fanHosted.status})`);

const wrongChallenge = await verifyPresentationOnChain(fanVp, { expectedChallenge: newChallenge(), ...trust });
expect(!wrongChallenge.ok && wrongChallenge.code === 'wrong-challenge', 'replay against another challenge is rejected');
const untrusted = await verifyPresentationOnChain(fanVp, { expectedChallenge: fanChallenge, trustedRegistries: [ticketRegistry] });
expect(!untrusted.ok && untrusted.code === 'untrusted-issuer', 'presentation from an untrusted registry is rejected');

const minorValues = verifiedFanValues({ fanId: newFanId(), adult: 0, homeFan: 1, agentId: 8n, memberSince: new Date() });
const minorCred = signCredential({ global, holderId: fanHolder.public, registry: fanRegistry, values: minorValues, issuerKey: issuerKey.secret });
try {
    await presentCredential({ ...fanHeld, ...minorCred, statements: fanSpec, challenge: newChallenge(), global });
    expect(false, 'unprovable statement must throw');
} catch (e) {
    expect(e instanceof UnprovableStatementError, `adult=0 cannot prove adult >= 1 (${(e as Error).message})`);
}

console.log('revoke fan as issuer');
const fanRevoke = await step('fan: revoke as issuer', () =>
    revokeAsIssuer({ registry: fanRegistry, issuerAccount, holderPubKey: fanHolder.public, reason: 'e2e: membership withdrawn' })
);
console.log(`  revoked ${fanRevoke.txHash}`);
expect((await credentialStatus(fanRegistry, fanHolder.public)) === 'Revoked', 'fan credential is Revoked');
const afterRevoke = await verifyPresentationOnChain(fanVp, { expectedChallenge: fanChallenge, required: fanRequired, ...trust });
expect(!afterRevoke.ok && afterRevoke.code === 'not-active', `old presentation now fails: ${afterRevoke.ok ? '' : afterRevoke.reason}`);
const freshChallenge = newChallenge();
const freshVp = await presentCredential({ ...fanHeld, statements: fanSpec, challenge: freshChallenge, global });
const freshVerdict = await verifyPresentationOnChain(freshVp, { expectedChallenge: freshChallenge, required: fanRequired, ...trust });
expect(!freshVerdict.ok && freshVerdict.credentials[0]?.status === 'Revoked', 'fresh presentation of the revoked credential fails with status Revoked');
const hostedRevoked = await verifyWithHostedVerifier(freshVp);
expect(!hostedRevoked.ok, `hosted verifier rejects the revoked credential (HTTP ${hostedRevoked.status}: ${JSON.stringify(hostedRevoked.body).slice(0, 120)})`);

// ---------------------------------------------------------------- ticket

console.log('ticket');
const ticketHolder = newHolderKey();
const ticket = ticketValues({
    eventId: 'DEN-SWE-0412',
    section: 'S2',
    row: '7',
    seat: '14',
    zone: 'side',
    faceValue: 49_500_000n,
    currency: 'CCD',
    tier: 'centre',
});
const ticketCred = await step('ticket: sign commitments', () =>
    signCredential({ global, holderId: ticketHolder.public, registry: ticketRegistry, values: ticket, issuerKey: issuerKey.secret })
);
// A fan buying two seats: both tickets are registered concurrently from the same issuer account.
const companionHolder = newHolderKey();
const issueTicket = (holderPubKey: string) =>
    registerCredential({
        registry: ticketRegistry,
        issuerAccount,
        holderPubKey,
        validFrom: new Date(Date.now() - 60_000),
        validUntil: new Date(Date.now() + 30 * 24 * 3600_000),
        metadataUrl: credentialUrls('ticket').credentialMetadata,
        holderRevocable: true,
    });
const [ticketIssue, companionIssue] = await step('ticket: register 2 on chain', () =>
    Promise.all([issueTicket(ticketHolder.public), issueTicket(companionHolder.public)])
);
console.log(`  issued ${ticketIssue.txHash}`);
console.log(`  issued ${companionIssue.txHash} (companion seat, same block window)`);

const gateChallenge = challengeFor('stubborn-gate:v1', 'DEN-SWE-0412', 'gate-north', String(Math.floor(Date.now() / 15_000)));
const ticketSpec: AtomicStatementV2[] = ['eventId', 'section', 'seat'].map((attributeTag) => ({ type: StatementTypes.RevealAttribute, attributeTag }));
const ticketVp = await step('ticket: prove', () =>
    presentCredential({
        registry: ticketRegistry,
        holder: ticketHolder,
        ...ticketCred,
        credentialType: CREDENTIAL_TYPES.ticket,
        statements: ticketSpec,
        challenge: gateChallenge,
        global,
    })
);
const ticketLocal = await step('ticket: verify (local)', () =>
    verifyPresentationOnChain(ticketVp, { expectedChallenge: gateChallenge, required: [web3Statement(ticketRegistry, ticketSpec)], ...trust })
);
expect(ticketLocal.ok, `ticket verifies (${ticketLocal.ok ? '' : ticketLocal.reason})`);
const seat = ticketLocal.credentials[0].revealed;
expect(seat.eventId === 'DEN-SWE-0412' && seat.section === 'S2' && seat.seat === '14', `gate sees ${seat.eventId} ${seat.section} seat ${seat.seat} and nothing else`);
const ticketHosted = await step('ticket: verify (hosted)', () => verifyWithHostedVerifier(ticketVp));
expect(ticketHosted.ok, `hosted verifier accepts the ticket (HTTP ${ticketHosted.status})`);

// One presentation, two credentials: a lounge seat needs the ticket and proof of age together.
const comboChallenge = newChallenge();
const ticketHeld = { registry: ticketRegistry, holder: ticketHolder, ...ticketCred, credentialType: CREDENTIAL_TYPES.ticket };
const comboVp = await step('ticket+identity: prove', () =>
    createPresentation({
        challenge: comboChallenge,
        global,
        parts: [
            { kind: 'web3', ...ticketHeld, statements: ticketSpec },
            { kind: 'account', persona: mikkel, statements: (b) => b.addMinimumAge(18) },
        ],
    })
);
const combo = await step('ticket+identity: verify', () => verifyPresentationOnChain(comboVp, { expectedChallenge: comboChallenge, ...trust }));
expect(combo.ok && combo.credentials.length === 2, `combined presentation verifies (${combo.ok ? 'ticket + 18+' : combo.reason})`);

console.log('return ticket (holder revocation)');
const ticketReturn = await step('ticket: revoke as holder', () =>
    revokeAsHolder({ registry: ticketRegistry, sender: relay, holder: ticketHolder, reason: 'e2e: returned to box office' })
);
console.log(`  returned ${ticketReturn.txHash}`);
expect((await credentialStatus(ticketRegistry, ticketHolder.public)) === 'Revoked', 'ticket is Revoked after the holder returned it');

// ---------------------------------------------------------------- record

const run = {
    at: new Date().toISOString(),
    totalMs: Date.now() - t0,
    registries: {
        verifiedFan: { ...registries.verifiedFan, explorer: explorer.instance(fanRegistry.index, fanRegistry.subindex) },
        ticket: { ...registries.ticket, explorer: explorer.instance(ticketRegistry.index, ticketRegistry.subindex) },
    },
    fan: {
        holder: fanHolder.public,
        issueTx: fanIssue.txHash,
        revokeTx: fanRevoke.txHash,
        issueExplorer: fanIssue.explorer,
        revokeExplorer: fanRevoke.explorer,
        hostedVerifier: fanHosted.body,
    },
    ticket: {
        holder: ticketHolder.public,
        issueTx: ticketIssue.txHash,
        holderRevokeTx: ticketReturn.txHash,
        companionIssueTx: companionIssue.txHash,
        issueExplorer: ticketIssue.explorer,
        holderRevokeExplorer: ticketReturn.explorer,
    },
    presentationBytes: { fan: fanVp.toString().length, ticket: ticketVp.toString().length },
    timingsMs: timings,
};
writeJson('cis4-e2e-last.json', run);
console.log(JSON.stringify({ registries: run.registries, fan: { ...run.fan, hostedVerifier: undefined }, ticket: run.ticket, timingsMs: timings }, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2));
process.exit(0);
