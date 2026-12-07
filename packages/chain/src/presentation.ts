// Verifiable presentations: zero-knowledge proofs about credentials, answering a verifier's challenge.
//
// Holder side: build statements, check they are provable, and produce a presentation from either a
// Web3 ID credential (CIS-4 registry) or an account credential (identity provider).
// Verifier side: check the challenge, that every issuer is trusted, that every credential is Active
// on chain, that the proofs verify, and that the proven statements cover what was asked for.
import {
    type AccountCommitmentInput,
    type AccountCredentialStatement,
    AccountStatementBuild,
    type AtomicStatementV2,
    type AttributeType,
    type CommitmentInput,
    type CredentialSchemaSubject,
    type CredentialStatement,
    type CredentialStatements,
    type CredentialWithMetadata,
    type CryptographicParameters,
    type RequestStatement,
    StatementTypes,
    type StatementAttributeType,
    type StatementBuilder,
    VerifiablePresentation,
    type VerifiableCredentialStatement,
    type Web3IdProofRequest,
    Web3StatementBuilder,
    canProveAtomicStatement,
    createAccountDID,
    createWeb3CommitmentInput,
    createWeb3IdDID,
    verifyCredentialMetadata,
    getVerifiablePresentation,
    isTimestampAttribute,
    sha256,
    verifyAtomicStatements,
    verifyPresentation,
} from '@concordium/web-sdk';

import {
    type CredentialStatusName,
    type Ed25519Key,
    type RegistryAddress,
    isTransient,
    registryContract,
    registryInfo,
    statusName,
    toContractAddress,
    withRetry,
} from './cis4.ts';
import { grpc } from './network.ts';

export const NETWORK = 'Testnet' as const;
export const HOSTED_VERIFIER_URL = 'https://web3id-verifier.testnet.concordium.com/v0/verify';

// ---------------------------------------------------------------- errors

export type UnprovableStatement = { credential: string; statement: AtomicStatementV2 };

/**
 * The holder's attributes do not satisfy the requested statements. Raised before proving: the prover
 * would otherwise return a presentation that fails verification (ranges) or abort outright (sets).
 */
export class UnprovableStatementError extends Error {
    constructor(readonly failing: UnprovableStatement[]) {
        super(
            `cannot prove: ${failing
                .map(({ credential, statement }) => `${credential} ${statement.attributeTag} ${statement.type}`)
                .join('; ')}`
        );
        this.name = 'UnprovableStatementError';
    }
}

export class InvalidChallengeError extends Error {
    constructor(challenge: unknown) {
        super(`challenge must be 32 bytes of hex, got ${JSON.stringify(challenge)}`);
        this.name = 'InvalidChallengeError';
    }
}

// ---------------------------------------------------------------- challenges

const CHALLENGE = /^[0-9a-f]{64}$/;

/** Throws {@link InvalidChallengeError} unless `c` is 32 bytes of lowercase hex. */
export function assertChallenge(c: unknown): asserts c is string {
    if (typeof c !== 'string' || !CHALLENGE.test(c)) throw new InvalidChallengeError(c);
}

/** A fresh random challenge (32 bytes, hex). */
export function newChallenge(): string {
    return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex');
}

/** A deterministic challenge bound to context, e.g. `challengeFor('box-office', orderId, nonce)`. */
export function challengeFor(...parts: string[]): string {
    return Buffer.from(sha256([Buffer.from(parts.join('|'), 'utf8')])).toString('hex');
}

// ---------------------------------------------------------------- statements

/** The SDK statement builder handed to {@link StatementSpec} callbacks. */
export type AttributeStatementBuilder = StatementBuilder<StatementAttributeType, string>;
type Builder = AttributeStatementBuilder;
/** Statements as data, or a callback on the SDK statement builder. */
export type StatementSpec = AtomicStatementV2[] | ((b: Builder) => void);
export type AccountStatementSpec = AtomicStatementV2[] | ((b: AccountStatementBuild) => void);

/** A statement about a Web3 ID credential from one of the given registries. */
export function web3Statement(
    registries: RegistryAddress | RegistryAddress[],
    spec: StatementSpec,
    schema?: CredentialSchemaSubject
): VerifiableCredentialStatement {
    const list = (Array.isArray(registries) ? registries : [registries]).map(toContractAddress);
    const [statement] = new Web3StatementBuilder()
        .addForVerifiableCredentials(
            list,
            (b) => {
                if (typeof spec === 'function') spec(b);
                else for (const s of spec) pushAtomic(b, s);
            },
            schema
        )
        .getStatements();
    verifyAtomicStatements(statement.statement, schema);
    return statement as VerifiableCredentialStatement;
}

/** A statement about an account credential issued by one of the given identity providers. */
export function accountStatement(idps: number | number[], spec: AccountStatementSpec): AccountCredentialStatement {
    const list = Array.isArray(idps) ? idps : [idps];
    const [statement] = new Web3StatementBuilder()
        .addForIdentityCredentials(list, (b) => {
            if (typeof spec === 'function') spec(b);
            else for (const s of spec) pushAtomic(b, s);
        })
        .getStatements();
    verifyAtomicStatements(statement.statement);
    return statement as AccountCredentialStatement;
}

function pushAtomic(b: Builder, s: AtomicStatementV2) {
    switch (s.type) {
        case StatementTypes.AttributeInRange:
            b.addRange(s.attributeTag, s.lower, s.upper);
            break;
        case StatementTypes.AttributeInSet:
            b.addMembership(s.attributeTag, s.set);
            break;
        case StatementTypes.AttributeNotInSet:
            b.addNonMembership(s.attributeTag, s.set);
            break;
        case StatementTypes.RevealAttribute:
            b.revealAttribute(s.attributeTag);
            break;
        default:
            throw new Error(`unknown statement type ${(s as { type: string }).type}`);
    }
}

/** The atomic statements the given attribute values do not satisfy (empty when all are provable). */
export function unprovableStatements(statements: AtomicStatementV2[], values: Record<string, AttributeType>): AtomicStatementV2[] {
    return statements.filter((s) => {
        try {
            return !canProveAtomicStatement(s, values);
        } catch {
            return true;
        }
    });
}

// ---------------------------------------------------------------- holder side

let globalContext: Promise<CryptographicParameters> | undefined;

/** Chain cryptographic parameters (fetched once). */
export function cryptoParams(): Promise<CryptographicParameters> {
    globalContext ??= withRetry(() => grpc().getCryptographicParameters());
    globalContext.catch(() => (globalContext = undefined));
    return globalContext;
}

/** A Web3 ID credential as the holder keeps it. */
export type HeldWeb3Credential = {
    registry: RegistryAddress;
    holder: Ed25519Key;
    /** All attribute values of the credential (the issuer signed commitments to every one of them). */
    values: Record<string, AttributeType>;
    randomness: Record<string, string>;
    signature: string;
    /** The registry's credential type; looked up on chain when omitted. */
    credentialType?: string;
};

/** The account credential side of a persona (an identity-backed Concordium account). */
export type AccountPersona = {
    identityProviderIndex: number;
    account: { credId: string };
    attributes: Record<string, string>;
    cdiRandomness: { attributesRand: Record<string, string> };
};

export type PresentationPart =
    | ({ kind: 'web3'; statements: StatementSpec; schema?: CredentialSchemaSubject } & HeldWeb3Credential)
    | { kind: 'account'; persona: AccountPersona; statements: AccountStatementSpec };

type Prepared = { request: RequestStatement; input: CommitmentInput };

async function prepare(part: PresentationPart): Promise<Prepared> {
    if (part.kind === 'web3') {
        const { registry, holder } = part;
        const statement = web3Statement(registry, part.statements, part.schema).statement;
        const label = `credential ${holder.public.slice(0, 12)}`;
        const failing = unprovableStatements(statement, part.values);
        if (failing.length) throw new UnprovableStatementError(failing.map((s) => ({ credential: label, statement: s })));
        const credentialType = part.credentialType ?? (await registryInfo(registry)).credentialType;
        return {
            request: {
                id: createWeb3IdDID(NETWORK, holder.public.toLowerCase(), registry.index, registry.subindex),
                statement,
                type: ['VerifiableCredential', 'ConcordiumVerifiableCredential', credentialType],
            },
            input: createWeb3CommitmentInput(holder.secret, { id: '', attributes: part.values }, part.randomness, part.signature),
        };
    }
    const p = part.persona;
    const statement = accountStatement(p.identityProviderIndex, part.statements).statement as AtomicStatementV2[];
    const failing = unprovableStatements(statement, p.attributes);
    if (failing.length) {
        throw new UnprovableStatementError(failing.map((s) => ({ credential: `account ${p.account.credId.slice(0, 12)}`, statement: s })));
    }
    const tags = statement.map((s) => s.attributeTag);
    const noRandomness = tags.filter((k) => !p.cdiRandomness.attributesRand[k]);
    if (noRandomness.length) throw new Error(`account credential has no commitment for: ${noRandomness.join(', ')}`);
    const input: AccountCommitmentInput = {
        type: 'account',
        issuer: p.identityProviderIndex,
        values: Object.fromEntries(tags.map((k) => [k, p.attributes[k]])),
        randomness: Object.fromEntries(tags.map((k) => [k, p.cdiRandomness.attributesRand[k]])),
    };
    return { request: { id: createAccountDID(NETWORK, p.account.credId), statement }, input };
}

/**
 * Proves statements about one or more credentials in a single presentation bound to `challenge`.
 * Throws {@link UnprovableStatementError} before proving if any statement does not hold.
 */
export async function createPresentation(input: {
    challenge: string;
    parts: PresentationPart[];
    global?: CryptographicParameters;
}): Promise<VerifiablePresentation> {
    assertChallenge(input.challenge);
    if (input.parts.length === 0) throw new Error('nothing to present');
    const prepared: Prepared[] = [];
    for (const part of input.parts) prepared.push(await prepare(part));
    const global = input.global ?? (await cryptoParams());
    const request: Web3IdProofRequest = { challenge: input.challenge, credentialStatements: prepared.map((p) => p.request) };
    return getVerifiablePresentation({ request, globalContext: global, commitmentInputs: prepared.map((p) => p.input) });
}

/** Proves statements about a Web3 ID credential held by the given key. */
export function presentCredential(
    input: HeldWeb3Credential & { statements: StatementSpec; challenge: string; schema?: CredentialSchemaSubject; global?: CryptographicParameters }
): Promise<VerifiablePresentation> {
    const { challenge, global, ...part } = input;
    return createPresentation({ challenge, global, parts: [{ kind: 'web3', ...part }] });
}

/** Proves statements about the identity behind a persona's account credential. */
export function presentAccountCredential(input: {
    persona: AccountPersona;
    statements: AccountStatementSpec;
    challenge: string;
    global?: CryptographicParameters;
}): Promise<VerifiablePresentation> {
    return createPresentation({
        challenge: input.challenge,
        global: input.global,
        parts: [{ kind: 'account', persona: input.persona, statements: input.statements }],
    });
}

// ---------------------------------------------------------------- verifier side

export type VerifyOptions = {
    /** The challenge (or any of the challenges) the verifier issued for this presentation. */
    expectedChallenge: string | string[];
    /** Registries whose Web3 ID credentials are accepted. */
    trustedRegistries?: RegistryAddress[];
    /** Identity providers whose account credentials are accepted. */
    trustedIdps?: number[];
    /** Statements the presentation must prove (typically the ones sent to the holder). */
    required?: CredentialStatements;
};

export type VerifiedCredential = {
    /** Credential subject DID. */
    id: string;
    kind: 'web3' | 'account';
    registry?: RegistryAddress;
    idp?: number;
    status: CredentialStatusName;
    /** Holder public key (Web3 ID) or credential registration id (account). */
    holder: string;
    revealed: Record<string, AttributeType>;
    statement: AtomicStatementV2[];
};

export type VerificationFailure =
    | 'malformed'
    | 'wrong-challenge'
    | 'wrong-network'
    | 'untrusted-issuer'
    | 'not-active'
    | 'invalid-proof'
    | 'missing-statement';

export type VerificationResult =
    | { ok: true; challenge: string; credentials: VerifiedCredential[] }
    | { ok: false; code: VerificationFailure; reason: string; credentials: VerifiedCredential[] };

type VerifiableCredentialProof = VerifiablePresentation['verifiableCredential'][number];

const WEB3_ISSUER = /^did:ccd:(testnet|mainnet):sci:(\d+):(\d+)\/issuer$/;
const IDP_ISSUER = /^did:ccd:(testnet|mainnet):idp:(\d+)$/;
const SUBJECT_KEY = /^did:ccd:(testnet|mainnet):(pkc|cred):([0-9a-fA-F]+)$/;

type ParsedIssuer = { kind: 'web3'; registry: RegistryAddress } | { kind: 'account'; idp: number };

function parseIssuer(vc: VerifiableCredentialProof): ParsedIssuer & { network: string } {
    const w = WEB3_ISSUER.exec(vc.issuer);
    if (w) return { kind: 'web3', network: w[1], registry: { index: BigInt(w[2]), subindex: BigInt(w[3]) } };
    const a = IDP_ISSUER.exec(vc.issuer);
    if (a) return { kind: 'account', network: a[1], idp: Number(a[2]) };
    throw new Error(`unrecognised issuer ${vc.issuer}`);
}

const sameRegistry = (a: RegistryAddress, b: { index: bigint; subindex: bigint }) =>
    BigInt(a.index) === BigInt(b.index) && BigInt(a.subindex) === BigInt(b.subindex);

function describe(vc: VerifiableCredentialProof, issuer: ParsedIssuer, status: CredentialStatusName): VerifiedCredential {
    const statement = vc.credentialSubject.statement as AtomicStatementV2[];
    const proofs = vc.credentialSubject.proof.proofValue;
    const revealed: Record<string, AttributeType> = {};
    statement.forEach((s, i) => {
        const p = proofs[i];
        if (s.type === StatementTypes.RevealAttribute && p && p.type === StatementTypes.RevealAttribute) revealed[s.attributeTag] = p.attribute;
    });
    return {
        id: vc.credentialSubject.id,
        kind: issuer.kind,
        registry: issuer.kind === 'web3' ? issuer.registry : undefined,
        idp: issuer.kind === 'account' ? issuer.idp : undefined,
        status,
        holder: SUBJECT_KEY.exec(vc.credentialSubject.id)?.[3]?.toLowerCase() ?? vc.credentialSubject.id,
        revealed,
        statement,
    };
}

/** Canonical text form of an atomic statement, so statements compare equal regardless of number/date encoding. */
export function canonicalStatement(s: AtomicStatementV2): string {
    const v = (x: AttributeType | number): string => {
        if (typeof x === 'bigint' || typeof x === 'number') return `n:${BigInt(x)}`;
        if (typeof x === 'string') return `s:${x}`;
        if (isTimestampAttribute(x)) return `t:${Date.parse(x.timestamp)}`;
        return `?:${JSON.stringify(x)}`;
    };
    switch (s.type) {
        case StatementTypes.AttributeInRange:
            return `${s.attributeTag}|range|${v(s.lower)}|${v(s.upper)}`;
        case StatementTypes.AttributeInSet:
            return `${s.attributeTag}|in|${s.set.map(v).sort().join(',')}`;
        case StatementTypes.AttributeNotInSet:
            return `${s.attributeTag}|notin|${s.set.map(v).sort().join(',')}`;
        default:
            return `${s.attributeTag}|reveal`;
    }
}

function qualifies(required: CredentialStatement, c: VerifiedCredential): boolean {
    const q = required.idQualifier;
    if (q.type === 'sci') return c.kind === 'web3' && !!c.registry && q.issuers.some((r) => sameRegistry(c.registry!, r));
    return c.kind === 'account' && c.idp !== undefined && q.issuers.includes(c.idp);
}

/**
 * Required statements not covered by the presentation's credentials. Each required credential statement
 * must be matched by a distinct credential from a qualifying issuer that proves every atomic statement.
 */
export function missingStatements(required: CredentialStatements, credentials: VerifiedCredential[]): CredentialStatement[] {
    const used = new Set<number>();
    const missing: CredentialStatement[] = [];
    for (const req of required) {
        const want = req.statement.map((s) => canonicalStatement(s as AtomicStatementV2));
        const idx = credentials.findIndex((c, i) => {
            if (used.has(i) || !qualifies(req, c)) return false;
            const have = new Set(c.statement.map(canonicalStatement));
            return want.every((w) => have.has(w));
        });
        if (idx < 0) missing.push(req);
        else used.add(idx);
    }
    return missing;
}

function toPresentation(vp: VerifiablePresentation | string): VerifiablePresentation {
    if (typeof vp === 'string') return VerifiablePresentation.fromString(vp);
    // Normalise objects that went through plain JSON (numbers instead of bigints).
    return vp instanceof VerifiablePresentation ? vp : VerifiablePresentation.fromString(JSON.stringify(vp));
}

/** Pre-flight checks that need no chain access: shape, network, challenge, trusted issuers. */
export function checkPresentationContext(
    vp: VerifiablePresentation,
    opts: VerifyOptions
): { ok: true; issuers: ParsedIssuer[] } | { ok: false; code: VerificationFailure; reason: string } {
    const expected = Array.isArray(opts.expectedChallenge) ? opts.expectedChallenge : [opts.expectedChallenge];
    if (!Array.isArray(vp.verifiableCredential) || vp.verifiableCredential.length === 0) {
        return { ok: false, code: 'malformed', reason: 'presentation has no credentials' };
    }
    if (!expected.includes(vp.presentationContext)) {
        return { ok: false, code: 'wrong-challenge', reason: 'presentation does not answer the expected challenge' };
    }
    const issuers: ParsedIssuer[] = [];
    for (const vc of vp.verifiableCredential) {
        let parsed;
        try {
            parsed = parseIssuer(vc);
        } catch (e) {
            return { ok: false, code: 'malformed', reason: (e as Error).message };
        }
        if (parsed.network !== NETWORK.toLowerCase()) {
            return { ok: false, code: 'wrong-network', reason: `credential is on ${parsed.network}` };
        }
        if (parsed.kind === 'web3' && !(opts.trustedRegistries ?? []).some((r) => sameRegistry(r, parsed.registry))) {
            return { ok: false, code: 'untrusted-issuer', reason: `registry ${parsed.registry.index}:${parsed.registry.subindex} is not trusted` };
        }
        if (parsed.kind === 'account' && !(opts.trustedIdps ?? []).includes(parsed.idp)) {
            return { ok: false, code: 'untrusted-issuer', reason: `identity provider ${parsed.idp} is not trusted` };
        }
        issuers.push(parsed);
    }
    return { ok: true, issuers };
}

/**
 * Verifies a presentation against public data already fetched from chain. Pure apart from the
 * proof verification itself; {@link verifyPresentationOnChain} fetches the data and calls this.
 */
export function verifyPresentationWithPublicData(
    presentation: VerifiablePresentation | string,
    publicData: CredentialWithMetadata[],
    global: CryptographicParameters,
    opts: VerifyOptions
): VerificationResult {
    let vp: VerifiablePresentation;
    try {
        vp = toPresentation(presentation);
    } catch (e) {
        return { ok: false, code: 'malformed', reason: `unparseable presentation: ${(e as Error).message}`, credentials: [] };
    }
    const ctx = checkPresentationContext(vp, opts);
    if (!ctx.ok) return { ...ctx, credentials: [] };
    if (publicData.length !== vp.verifiableCredential.length) {
        return { ok: false, code: 'malformed', reason: 'public data does not match the credentials', credentials: [] };
    }

    const credentials = vp.verifiableCredential.map((vc, i) => describe(vc, ctx.issuers[i], statusName(publicData[i].status)));

    let proven: Web3IdProofRequest;
    try {
        proven = verifyPresentation(vp, global, publicData.map((d) => d.inputs));
    } catch (e) {
        return { ok: false, code: 'invalid-proof', reason: String((e as Error)?.message ?? e), credentials };
    }
    if (proven.challenge !== vp.presentationContext) {
        return { ok: false, code: 'wrong-challenge', reason: 'proof is bound to a different challenge', credentials };
    }

    const inactive = credentials.find((c) => c.status !== 'Active');
    if (inactive) return { ok: false, code: 'not-active', reason: `credential ${inactive.holder} is ${inactive.status}`, credentials };

    if (opts.required?.length) {
        const missing = missingStatements(opts.required, credentials);
        if (missing.length) {
            const what = missing.flatMap((m) => m.statement.map((s) => `${s.attributeTag} ${s.type}`)).join(', ');
            return { ok: false, code: 'missing-statement', reason: `presentation does not prove: ${what}`, credentials };
        }
    }
    return { ok: true, challenge: vp.presentationContext, credentials };
}

// A registry's issuer key is fixed when the registry is created, so it is fetched once per registry.
const issuerKeys = new Map<string, Promise<string>>();
function registryIssuerKey(registry: RegistryAddress): Promise<string> {
    const key = `${registry.index}:${registry.subindex}`;
    let k = issuerKeys.get(key);
    if (!k) {
        k = registryContract(registry).then((c) => withRetry(() => c.issuer()));
        k.catch(() => issuerKeys.delete(key));
        issuerKeys.set(key, k);
    }
    return k;
}

/** On-chain data a credential proof is checked against: issuer key and live status (one contract call when warm). */
async function publicDataFor(vc: VerifiableCredentialProof, issuer: ParsedIssuer): Promise<CredentialWithMetadata> {
    if (issuer.kind === 'account') return verifyCredentialMetadata(grpc(), NETWORK, vc);
    const holder = SUBJECT_KEY.exec(vc.credentialSubject.id)?.[3];
    if (!holder) throw new Error(`unrecognised credential subject ${vc.credentialSubject.id}`);
    const c = await registryContract(issuer.registry);
    const [issuerPk, status] = await Promise.all([registryIssuerKey(issuer.registry), c.credentialStatus(holder.toLowerCase())]);
    return { status, inputs: { type: 'web3', issuerPk } };
}

/** Fetches the chain parameters and registry clients up front so the first verification is as fast as later ones. */
export async function warmUpVerifier(registries: RegistryAddress[] = []): Promise<void> {
    await Promise.all([cryptoParams(), ...registries.map(registryIssuerKey)]);
}

/**
 * Full verification of a presentation against the chain: challenge, trusted issuers, credential
 * status (from the CIS-4 registry or the account), ZK proofs, and required statements.
 */
export async function verifyPresentationOnChain(presentation: VerifiablePresentation | string, opts: VerifyOptions): Promise<VerificationResult> {
    let vp: VerifiablePresentation;
    try {
        vp = toPresentation(presentation);
    } catch (e) {
        return { ok: false, code: 'malformed', reason: `unparseable presentation: ${(e as Error).message}`, credentials: [] };
    }
    // Reject untrusted issuers before touching the chain on their behalf.
    const ctx = checkPresentationContext(vp, opts);
    if (!ctx.ok) return { ...ctx, credentials: [] };

    let publicData: CredentialWithMetadata[];
    try {
        publicData = await Promise.all(vp.verifiableCredential.map((vc, i) => withRetry(() => publicDataFor(vc, ctx.issuers[i]))));
    } catch (e) {
        if (isTransient(e)) throw e;
        return { ok: false, code: 'not-active', reason: `credential not found on chain: ${(e as Error).message}`, credentials: [] };
    }
    return verifyPresentationWithPublicData(vp, publicData, await cryptoParams(), opts);
}

export type HostedVerification = { ok: boolean; status: number; body: unknown };

/**
 * Second opinion from Concordium's hosted Web3 ID verifier. It checks proofs and credential
 * status, but not the challenge or which issuers to trust; use alongside {@link verifyPresentationOnChain}.
 */
export async function verifyWithHostedVerifier(
    presentation: VerifiablePresentation | string,
    url = HOSTED_VERIFIER_URL,
    timeoutMs = 20_000
): Promise<HostedVerification> {
    const body = typeof presentation === 'string' ? presentation : presentation.toString();
    const r = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await r.text();
    let parsed: unknown = text;
    try {
        parsed = JSON.parse(text);
    } catch {
        // plain-text error bodies are returned as is
    }
    return { ok: r.ok, status: r.status, body: parsed };
}
