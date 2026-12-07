// Headless devnet-p11-3 accounts: Test IdP identity -> credential deployment ->
// CCD drop (fees) -> PLT faucet drop (the tokens we lock). Same flow as the
// testnet persona tooling, pointed at the devnet services.
// Keys are written to secrets/devnet/<name>.json, which is gitignored.
import {
    AccountAddress,
    AttributesKeys,
    BlockHash,
    ConcordiumHdWallet,
    CredentialInputNoSeed,
    CryptographicParameters,
    IdentityObjectV1,
    TransactionExpiry,
    TransactionHash,
    buildBasicAccountSigner,
    createCredentialPayloadNoSeed,
    createIdentityRequestWithKeys,
    getAccountAddress,
    serializeCredentialDeploymentPayload,
    signCredentialTransaction,
    type AccountSigner,
} from '@concordium/web-sdk';
import type { ConcordiumGRPCNodeClient } from '@concordium/web-sdk/nodejs';
import { generateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { DEVNET, devnetClient, sleep } from './devnet.ts';

// Key derivation treats every non-mainnet chain as testnet (coin type 1).
const KEY_NETWORK = 'Testnet' as const;
const IDENTITY_INDEX = 0;
const CRED_NUMBER = 0;
// Never visited: only the IdP's redirect Location header is read.
const REDIRECT_URI = 'http://localhost:4173/confirm-identity';

const here = path.dirname(fileURLToPath(import.meta.url));
export const SECRETS_DIR = path.resolve(here, '../../../secrets/devnet');

export type DevnetPersona = {
    name: string;
    network: typeof DEVNET.name;
    createdAt: string;
    seedPhrase: string;
    identityProviderIndex: number;
    identity?: { codeUri: string; identityObject: { v: number; value: IdentityObjectV1 } };
    account?: { address: string; credId: string; txHash: string; blockHash: string };
    signKey?: string;
    verifyKey?: string;
    ccdDrop?: { txHash: string; blockHash: string };
    pltDrops?: Record<string, { txHash: string; at: string }>;
};

export type DevnetAccount = { name: string; address: AccountAddress.Type; signer: AccountSigner };

// ------------------------------------------------------------------ persona files

export const personaPath = (name: string) => path.join(SECRETS_DIR, `${name}.json`);

export function loadPersona(name: string): DevnetPersona | undefined {
    const file = personaPath(name);
    return fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as DevnetPersona) : undefined;
}

function savePersona(p: DevnetPersona) {
    fs.mkdirSync(SECRETS_DIR, { recursive: true });
    fs.writeFileSync(personaPath(p.name), JSON.stringify(p, null, 2));
}

/** Loads a finished persona as an address + signer pair. */
export function loadAccount(name: string): DevnetAccount {
    const p = loadPersona(name);
    if (!p?.account || !p.signKey) {
        throw new Error(`No devnet account "${name}" in ${SECRETS_DIR}. Run scripts/create-accounts.ts first.`);
    }
    return { name, address: AccountAddress.fromBase58(p.account.address), signer: buildBasicAccountSigner(p.signKey) };
}

// ------------------------------------------------------------------ identity

type IdpWithMeta = {
    ipInfo: any;
    arsInfos: Record<string, any>;
    metadata: { issuanceStart: string };
};

async function getIdp(ipIdentity: number): Promise<IdpWithMeta> {
    const list: IdpWithMeta[] = await (await fetch(`${DEVNET.walletProxy}/v2/ip_info`)).json();
    const ip = list.find((x) => x.ipInfo.ipIdentity === ipIdentity);
    if (!ip) throw new Error(`IdP ${ipIdentity} is not listed by ${DEVNET.walletProxy}`);
    return ip;
}

/**
 * Test IdP login, from CONCORDIUM_DEVNET_IDP_USERNAME / _PASSWORD or
 * secrets/devnet/idp-login.json ({ "username": "...", "password": "..." }).
 */
function idpLogin(): { username: string; password: string } {
    const file = path.join(SECRETS_DIR, 'idp-login.json');
    const fromFile = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
    const username = process.env.CONCORDIUM_DEVNET_IDP_USERNAME ?? fromFile.username;
    const password = process.env.CONCORDIUM_DEVNET_IDP_PASSWORD ?? fromFile.password;
    if (!username || !password) {
        throw new Error(
            `The ${DEVNET.name} Test IdP requires an invitation login. Put it in ${file} ` +
                'or set CONCORDIUM_DEVNET_IDP_USERNAME / CONCORDIUM_DEVNET_IDP_PASSWORD.'
        );
    }
    return { username, password };
}

/**
 * Headless issuance against the devnet Test IdP:
 * issuanceStart -> verifier form -> POST attributes -> identity/create -> poll code_uri.
 */
async function issueIdentity(opts: {
    seedPhrase: string;
    ipIdentity: number;
    attributes: Record<string, string>;
    expiry: string;
    global: CryptographicParameters;
}) {
    const ip = await getIdp(opts.ipIdentity);
    const wallet = ConcordiumHdWallet.fromSeedPhrase(opts.seedPhrase, KEY_NETWORK);
    const idObjectRequest = createIdentityRequestWithKeys({
        ipInfo: ip.ipInfo,
        arsInfos: ip.arsInfos,
        globalContext: opts.global,
        arThreshold: Math.min(Object.keys(ip.arsInfos).length - 1, 255),
        idCredSec: wallet.getIdCredSec(opts.ipIdentity, IDENTITY_INDEX).toString('hex'),
        prfKey: wallet.getPrfKey(opts.ipIdentity, IDENTITY_INDEX).toString('hex'),
        blindingRandomness: wallet.getSignatureBlindingRandomness(opts.ipIdentity, IDENTITY_INDEX).toString('hex'),
    });

    const startUrl =
        ip.metadata.issuanceStart +
        '?' +
        new URLSearchParams({
            scope: 'identity',
            response_type: 'code',
            redirect_uri: REDIRECT_URI,
            state: JSON.stringify({ idObjectRequest }),
        });
    const r1 = await fetch(startUrl, { redirect: 'manual' });
    const verifyUrl = r1.headers.get('location');
    if (r1.status !== 302 || !verifyUrl) throw new Error(`IdP start: expected 302, got ${r1.status} ${await r1.text()}`);
    if (verifyUrl.startsWith(REDIRECT_URI)) throw new Error(`IdP rejected the request: ${verifyUrl}`);

    const html = await (await fetch(verifyUrl)).text();
    const hidden: Record<string, string> = {};
    for (const m of html.matchAll(/<input\s+type="hidden"\s+name="([^"]+)"\s+value="([^"]*)"/g)) hidden[m[1]] = m[2];
    if (!hidden.id_cred_pub || !hidden.id_cred_pub_signature) throw new Error('IdP form: hidden fields not found');
    const action = html.match(/<form[^>]*action="([^"]+)"/)?.[1] ?? '/api/submit';

    // The devnet Test IdPs put the form behind a username/password that
    // Concordium hands out with an invitation (IDENTITY_PROVIDER_REQUIRE_LOGIN).
    const login = html.includes('name="password"') ? idpLogin() : {};
    const r3 = await fetch(new URL(action, verifyUrl), {
        method: 'POST',
        redirect: 'manual',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ ...hidden, ...login, ...opts.attributes, expiry: opts.expiry }),
    });
    const createUrl = r3.headers.get('location');
    if (r3.status !== 302 || !createUrl) throw new Error(`IdP submit: expected 302, got ${r3.status} ${await r3.text()}`);

    const r4 = await fetch(createUrl, { redirect: 'manual' });
    const finalLocation = r4.headers.get('location') ?? '';
    const codeUri = finalLocation.split('#code_uri=')[1];
    if (!codeUri) throw new Error(`IdP create: no code_uri in ${r4.status} ${finalLocation}`);

    for (let i = 0; i < 60; i++) {
        const j: any = await (await fetch(codeUri)).json();
        if (j.status === 'done') return { codeUri, identityObject: j.token.identityObject };
        if (j.status === 'error') throw new Error(`IdP error: ${j.detail}`);
        await sleep(2000);
    }
    throw new Error('IdP: identity object not ready after 120s');
}

// ------------------------------------------------------------------ account

async function deployAccount(opts: {
    seedPhrase: string;
    ipIdentity: number;
    idObject: IdentityObjectV1;
    global: CryptographicParameters;
    grpc: ConcordiumGRPCNodeClient;
}) {
    const ip = await getIdp(opts.ipIdentity);
    const wallet = ConcordiumHdWallet.fromSeedPhrase(opts.seedPhrase, KEY_NETWORK);
    const signKey = wallet.getAccountSigningKey(opts.ipIdentity, IDENTITY_INDEX, CRED_NUMBER).toString('hex');
    const verifyKey = wallet.getAccountPublicKey(opts.ipIdentity, IDENTITY_INDEX, CRED_NUMBER).toString('hex');
    const attributeRandomness: Record<string, string> = {};
    for (const k of Object.keys(AttributesKeys).filter((k) => isNaN(Number(k)))) {
        attributeRandomness[k] = wallet
            .getAttributeCommitmentRandomness(
                opts.ipIdentity,
                IDENTITY_INDEX,
                CRED_NUMBER,
                AttributesKeys[k as keyof typeof AttributesKeys]
            )
            .toString('hex');
    }

    const input: CredentialInputNoSeed = {
        revealedAttributes: [],
        idObject: opts.idObject,
        globalContext: opts.global,
        credNumber: CRED_NUMBER,
        ipInfo: ip.ipInfo,
        arsInfos: ip.arsInfos,
        attributeRandomness: attributeRandomness as any,
        credentialPublicKeys: { keys: { 0: { schemeId: 'Ed25519', verifyKey } }, threshold: 1 },
        idCredSec: wallet.getIdCredSec(opts.ipIdentity, IDENTITY_INDEX).toString('hex'),
        prfKey: wallet.getPrfKey(opts.ipIdentity, IDENTITY_INDEX).toString('hex'),
        sigRetrievelRandomness: wallet.getSignatureBlindingRandomness(opts.ipIdentity, IDENTITY_INDEX).toString('hex'),
    };
    const expiry = TransactionExpiry.fromDate(new Date(Date.now() + 360_000));
    const payload = createCredentialPayloadNoSeed(input, expiry);
    const signature = await signCredentialTransaction(payload, signKey);
    const raw = serializeCredentialDeploymentPayload([signature], payload);
    const txHash = await opts.grpc.sendCredentialDeploymentTransaction(raw, expiry);
    const address = getAccountAddress(payload.unsignedCdi.credId);
    const outcome = await opts.grpc.waitForTransactionFinalization(txHash, 180_000);
    if ((outcome.summary as any).type !== 'accountCreation') {
        throw new Error(`credential deployment did not create an account: ${JSON.stringify(outcome.summary)}`);
    }
    return {
        address: AccountAddress.toBase58(address),
        credId: payload.unsignedCdi.credId,
        txHash: TransactionHash.toHexString(txHash),
        blockHash: BlockHash.toHexString(outcome.blockHash),
        signKey,
        verifyKey,
    };
}

// ------------------------------------------------------------------ faucets

/** Waits for a transaction submitted by someone else's node (wallet proxy, faucet). */
async function waitFinalized(hash: string, grpc: ConcordiumGRPCNodeClient, timeoutMs = 180_000) {
    const th = TransactionHash.fromHexString(hash);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            const st = await grpc.getBlockItemStatus(th);
            if (st.status === 'finalized') return BlockHash.toHexString(st.outcome.blockHash);
        } catch (e: any) {
            if (e?.code !== 'NOT_FOUND') throw e;
        }
        await sleep(2000);
    }
    throw new Error(`transaction ${hash} not finalized after ${timeoutMs} ms`);
}

/** Wallet-proxy CCD drop (once per fresh account). The CCD pays transaction fees. */
async function ccdDrop(address: string, grpc: ConcordiumGRPCNodeClient) {
    let lastError = '';
    for (let i = 0; i < 6; i++) {
        const r = await fetch(`${DEVNET.walletProxy}/v0/testnetGTUDrop/${address}`, { method: 'PUT' });
        const text = await r.text();
        if (r.ok) {
            const { submissionId } = JSON.parse(text);
            return { txHash: submissionId as string, blockHash: await waitFinalized(submissionId, grpc) };
        }
        lastError = `${r.status} ${text}`;
        await sleep(5000);
    }
    throw new Error(`CCD drop failed: ${lastError}`);
}

/** Devnet PLT faucet: 1000 units of `tokenId`, once per account that never held it. */
export async function pltDrop(address: string, tokenId: string) {
    const r = await fetch(`${DEVNET.pltFaucet}/token-distribution/distribute`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ userAccount: address, tokenId }),
    });
    const started: any = await r.json();
    if (!r.ok || !started.processId) throw new Error(`PLT faucet: ${r.status} ${JSON.stringify(started)}`);
    for (let i = 0; i < 90; i++) {
        const st: any = await (await fetch(`${DEVNET.pltFaucet}/token-distribution/status/${started.processId}`)).json();
        if (st.status === 'completed') {
            const txHash = st.result?.transactionHash ?? st.steps?.[0]?.transactionHash;
            return { txHash: String(txHash), at: new Date().toISOString() };
        }
        if (st.status === 'failed') throw new Error(`PLT faucet failed: ${st.error ?? JSON.stringify(st)}`);
        await sleep(2000);
    }
    throw new Error('PLT faucet: no result after 180s');
}

// ------------------------------------------------------------------ orchestration

function testAttributes(label: string, ipIdentity: number): Record<string, string> {
    const rnd = () => String(Math.floor(Math.random() * 900000) + 100000);
    const ymd = (years: number) => {
        const d = new Date();
        return `${d.getFullYear() + years}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
    };
    const cap = label.charAt(0).toUpperCase() + label.slice(1);
    if (ipIdentity === DEVNET.businessIdp) {
        return {
            legalName: `${cap} Test ApS`,
            legalCountry: 'DK',
            businessNumber: `TEST-BIZ-${rnd()}`,
            registrationAuth: 'Fictional Test Registry',
        };
    }
    return {
        firstName: cap,
        lastName: 'Testesen',
        sex: '9',
        dob: '19950101',
        countryOfResidence: 'DK',
        nationality: 'DK',
        idDocType: '1',
        idDocNo: `TEST-DOC-${rnd()}`,
        idDocIssuer: 'DK',
        idDocIssuedAt: ymd(-2),
        idDocExpiresAt: ymd(5),
        nationalIdNo: `TEST-N-${rnd()}`,
        taxIdNo: `TEST-T-${rnd()}`,
    };
}

/**
 * Creates (or resumes) a funded devnet account. Each step is persisted, so a
 * re-run picks up at the first unfinished step.
 */
export async function ensureDevnetAccount(
    name: string,
    opts: { ipIdentity?: number; pltTokens?: string[]; log?: (msg: string) => void } = {}
): Promise<DevnetPersona> {
    const log = opts.log ?? (() => {});
    const grpc = devnetClient();
    let p = loadPersona(name);
    if (!p) {
        p = {
            name,
            network: DEVNET.name,
            createdAt: new Date().toISOString(),
            seedPhrase: generateMnemonic(wordlist, 256),
            identityProviderIndex: opts.ipIdentity ?? DEVNET.personalIdp,
        };
        savePersona(p);
    }

    if (!p.identity) {
        log(`${name}: identity at Test IdP ${p.identityProviderIndex}`);
        const global = await grpc.getCryptographicParameters();
        p.identity = await issueIdentity({
            seedPhrase: p.seedPhrase,
            ipIdentity: p.identityProviderIndex,
            attributes: testAttributes(name.split('-').pop() ?? name, p.identityProviderIndex),
            expiry: `${new Date().getFullYear() + 5}-12`,
            global,
        });
        savePersona(p);
    }

    if (!p.account) {
        log(`${name}: credential deployment`);
        const global = await grpc.getCryptographicParameters();
        const acc = await deployAccount({
            seedPhrase: p.seedPhrase,
            ipIdentity: p.identityProviderIndex,
            idObject: p.identity.identityObject.value,
            global,
            grpc,
        });
        p.account = { address: acc.address, credId: acc.credId, txHash: acc.txHash, blockHash: acc.blockHash };
        p.signKey = acc.signKey;
        p.verifyKey = acc.verifyKey;
        savePersona(p);
    }

    if (!p.ccdDrop) {
        log(`${name}: CCD drop to ${p.account.address}`);
        p.ccdDrop = await ccdDrop(p.account.address, grpc);
        savePersona(p);
    }

    for (const tokenId of opts.pltTokens ?? []) {
        p.pltDrops ??= {};
        if (p.pltDrops[tokenId]) continue;
        log(`${name}: ${tokenId} faucet drop`);
        p.pltDrops[tokenId] = await pltDrop(p.account.address, tokenId);
        savePersona(p);
    }
    return p;
}
