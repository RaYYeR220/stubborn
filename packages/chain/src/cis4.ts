// CIS-4 credential registries on Concordium: create a registry, register credentials,
// revoke them (as issuer or as holder) and read their status.
//
// Registries are instances of Concordium's standard `credential_registry` contract.
// Every write is signed by an account (the box office for issuer operations), submitted
// over gRPC and awaited until finalized; failures surface the contract's reject reason.
import {
    AccountAddress,
    type AccountSigner,
    BlockHash,
    CIS4,
    CIS4Contract,
    CcdAmount,
    ContractAddress,
    ContractName,
    Energy,
    type HexString,
    SequenceNumber,
    type InvokeContractResult,
    ModuleReference,
    Timestamp,
    Transaction,
    TransactionExpiry,
    TransactionHash,
    TransactionSummaryType,
    Web3IdSigner,
    buildBasicAccountSigner,
    isInitContractSummary,
    isRejectTransaction,
    serializeInitContractParameters,
} from '@concordium/web-sdk';

import { explorer, grpc } from './network.ts';

/** Concordium's standard CIS-4 `credential_registry` module, deployed on testnet. */
export const CREDENTIAL_REGISTRY_MODULE = '9630530e200d01cbf15890eb322e513755df1ba88bc5efac1cbead8002d24857';
export const CREDENTIAL_REGISTRY_CONTRACT = 'credential_registry';

export type RegistryAddress = { index: bigint; subindex: bigint };
/** An account that signs and pays for transactions. */
export type Sender = { address: string; signKey: string } | { address: string; signer: AccountSigner };
/** An ed25519 key pair, hex. */
export type Ed25519Key = { secret: string; public: string };
export type CredentialStatusName = 'Active' | 'Revoked' | 'Expired' | 'NotActivated';

export type TxResult = { txHash: string; blockHash: string; explorer: string };

export class ChainTxError extends Error {
    constructor(
        message: string,
        readonly txHash?: string,
        readonly rejectReason?: unknown
    ) {
        super(message);
        this.name = 'ChainTxError';
    }
}

const HEX32 = /^[0-9a-fA-F]{64}$/;
function assertKey(label: string, hex: string) {
    if (!HEX32.test(hex)) throw new Error(`${label} must be a 32-byte hex ed25519 public key`);
}

export const toContractAddress = (r: RegistryAddress | { index: bigint | number; subindex: bigint | number }) =>
    ContractAddress.create(BigInt(r.index), BigInt(r.subindex));

function senderParts(sender: Sender) {
    const signer = 'signer' in sender ? sender.signer : buildBasicAccountSigner(sender.signKey);
    return { address: AccountAddress.fromBase58(sender.address), signer };
}

const json = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x));

// ---------------------------------------------------------------- transport helpers

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function isTransient(e: unknown) {
    const code = (e as { code?: string })?.code;
    return code === 'UNAVAILABLE' || code === 'DEADLINE_EXCEEDED' || code === 'INTERNAL' || code === 'RESOURCE_EXHAUSTED';
}

/** Retries a read against the node on transient transport errors (the public testnet node returns sporadic 502s). */
export async function withRetry<T>(fn: () => Promise<T>, attempts = 4): Promise<T> {
    for (let i = 1; ; i++) {
        try {
            return await fn();
        } catch (e) {
            if (i >= attempts || !isTransient(e)) throw e;
            await sleep(400 * i);
        }
    }
}

/** Polls until the transaction is finalized, then throws if it was rejected. */
export async function waitFinalized(hash: TransactionHash.Type, timeoutMs = 120_000): Promise<TxResult & { summary: unknown }> {
    const hex = TransactionHash.toHexString(hash);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        let status;
        try {
            status = await grpc().getBlockItemStatus(hash);
        } catch (e) {
            const code = (e as { code?: string })?.code;
            if (code !== 'NOT_FOUND' && !isTransient(e)) throw e;
        }
        if (status?.status === 'finalized') {
            const { summary, blockHash } = status.outcome;
            if (summary && isRejectTransaction(summary)) {
                throw new ChainTxError(`transaction ${hex} rejected: ${json(summary.rejectReason)}`, hex, summary.rejectReason);
            }
            return { txHash: hex, blockHash: BlockHash.toHexString(blockHash), explorer: explorer.tx(hex), summary };
        }
        await sleep(1000);
    }
    throw new ChainTxError(`transaction ${hex} not finalized within ${timeoutMs} ms`, hex);
}

async function isKnownToNode(hash: TransactionHash.Type): Promise<boolean> {
    try {
        await grpc().getBlockItemStatus(hash);
        return true;
    } catch {
        return false;
    }
}

const accountQueues = new Map<string, Promise<unknown>>();
// Last nonce this process used per account. The public endpoint is load-balanced, so a node may not have
// seen a transaction sent a moment ago through another node; a recent local value wins over a lagging one.
const lastNonce = new Map<string, { nonce: bigint; at: number }>();
const NONCE_MEMORY_MS = 30_000;

/**
 * Signs and submits one account transaction. Submissions from the same account are serialised so
 * concurrent callers never reuse a nonce, and a send that fails in transport is retried with the same
 * signed bytes (same hash), so it is never submitted twice.
 */
export async function submit(
    sender: Sender,
    build: (header: Transaction.Metadata) => Transaction.Signable,
    expiry = TransactionExpiry.futureMinutes(5)
): Promise<TransactionHash.Type> {
    const { address, signer } = senderParts(sender);
    const key = AccountAddress.toBase58(address);
    const run = async () => {
        const { nonce } = await withRetry(() => grpc().getNextAccountNonce(address));
        const prev = lastNonce.get(key);
        const recent = prev && Date.now() - prev.at < NONCE_MEMORY_MS ? prev.nonce : undefined;
        const next = recent !== undefined && recent >= nonce.value ? recent + 1n : nonce.value;
        const unsigned = build({ sender: address, nonce: SequenceNumber.create(next), expiry });
        const signed = await Transaction.signAndFinalize(unsigned, signer);
        let hash = TransactionHash.fromHexString(Buffer.from(Transaction.getAccountTransactionHash(signed)).toString('hex'));
        for (let attempt = 1; ; attempt++) {
            try {
                hash = await grpc().sendTransaction(signed);
                break;
            } catch (e) {
                // The node may have accepted an earlier attempt even though the response was lost.
                if (await isKnownToNode(hash)) break;
                if (!isTransient(e) || attempt >= 5) throw e;
                await sleep(500 * attempt);
            }
        }
        lastNonce.set(key, { nonce: next, at: Date.now() });
        return hash;
    };
    const queued = (accountQueues.get(key) ?? Promise.resolve()).catch(() => undefined).then(run);
    accountQueues.set(key, queued);
    return queued;
}

/** Builds an update-contract transaction for `submit`. */
const updateTx = (payload: { payload: Parameters<typeof Transaction.updateContract>[0] }, energy: Energy.Type, signer: AccountSigner) =>
    (header: Transaction.Metadata) =>
        Transaction.updateContract(payload.payload, energy).addMetadata(header).addMultiSig(signer.getSignatureCount()).build();

const contracts = new Map<string, Promise<CIS4Contract>>();

/** A cached CIS4Contract client for a registry. */
export function registryContract(registry: RegistryAddress): Promise<CIS4Contract> {
    const key = `${registry.index}:${registry.subindex}`;
    let c = contracts.get(key);
    if (!c) {
        c = withRetry(() => CIS4Contract.create(grpc(), toContractAddress(registry)));
        c.catch(() => contracts.delete(key));
        contracts.set(key, c);
    }
    return c;
}

/** Dry-runs an update to surface contract errors before paying fees, and returns an energy budget with headroom. */
async function energyFor(dryRun: () => Promise<InvokeContractResult>, what: string) {
    const result = await withRetry(dryRun);
    if (result.tag !== 'success') {
        throw new ChainTxError(`${what} would fail: ${json(result.reason)}`, undefined, result.reason);
    }
    return Energy.create((result.usedEnergy.value * 12n) / 10n + 200n);
}

// ---------------------------------------------------------------- registry lifecycle

export type InitRegistryInput = {
    /** Account that signs the init and becomes the registry's issuer account. */
    issuerAccount: Sender;
    /** Ed25519 public key (hex) the issuer signs credential commitments with. */
    issuerPubKey: string;
    /** Credential type name, e.g. `StubbornVerifiedFan`. */
    credentialType: string;
    /** URL of the credential JSON schema. */
    schemaUrl: string;
    /** URL of the issuer metadata JSON. */
    metadataUrl: string;
    /** Optional third-party revocation keys. */
    revocationKeys?: string[];
};

/** Creates a new CIS-4 registry from the standard `credential_registry` module. */
export async function initRegistry(input: InitRegistryInput): Promise<TxResult & { registry: RegistryAddress }> {
    assertKey('issuerPubKey', input.issuerPubKey);
    for (const k of input.revocationKeys ?? []) assertKey('revocation key', k);
    if (Buffer.byteLength(input.credentialType) > 255) throw new Error('credentialType too long');

    const moduleRef = ModuleReference.fromHexString(CREDENTIAL_REGISTRY_MODULE);
    const schema = await withRetry(() => grpc().getEmbeddedSchema(moduleRef));
    if (!schema) throw new Error('credential_registry module has no embedded schema');
    const contractName = ContractName.fromString(CREDENTIAL_REGISTRY_CONTRACT);
    const parameter = serializeInitContractParameters(
        contractName,
        {
            issuer_metadata: { url: input.metadataUrl, hash: { None: [] } },
            credential_type: { credential_type: input.credentialType },
            schema: { schema_ref: { url: input.schemaUrl, hash: { None: [] } } },
            issuer_account: { Some: [input.issuerAccount.address] },
            issuer_key: input.issuerPubKey.toLowerCase(),
            revocation_keys: (input.revocationKeys ?? []).map((k) => k.toLowerCase()),
        },
        schema.buffer,
        schema.type === 'unversioned' ? schema.version : undefined
    );

    const { signer } = senderParts(input.issuerAccount);
    const payload = { moduleRef, amount: CcdAmount.zero(), initName: contractName, param: parameter };
    const hash = await submit(input.issuerAccount, (header) =>
        Transaction.initContract(payload, Energy.create(30_000)).addMetadata(header).addMultiSig(signer.getSignatureCount()).build()
    );
    const res = await waitFinalized(hash);
    const summary = res.summary as Parameters<typeof isInitContractSummary>[0];
    if (!summary || summary.type !== TransactionSummaryType.AccountTransaction || !isInitContractSummary(summary)) {
        throw new ChainTxError(`init ${res.txHash} did not create a contract`, res.txHash);
    }
    const ca = summary.contractInitialized.address;
    return { txHash: res.txHash, blockHash: res.blockHash, explorer: res.explorer, registry: { index: ca.index, subindex: ca.subindex } };
}

/** The registry's issuer public key, credential type, schema and issuer metadata. */
export async function registryInfo(registry: RegistryAddress) {
    const c = await registryContract(registry);
    const [issuerKey, metadata] = await Promise.all([withRetry(() => c.issuer()), withRetry(() => c.registryMetadata())]);
    return {
        issuerKey,
        credentialType: metadata.credentialType,
        schemaUrl: metadata.credentialSchema.url,
        issuerMetadataUrl: metadata.issuerMetadata.url,
    };
}

// ---------------------------------------------------------------- credentials

export type RegisterCredentialInput = {
    registry: RegistryAddress;
    /** The registry's issuer account. */
    issuerAccount: Sender;
    /** Holder public key (hex): the credential id. */
    holderPubKey: string;
    validFrom: Date;
    validUntil?: Date;
    /** URL of the credential metadata JSON (title, logo, colour). */
    metadataUrl: string;
    /** Whether the holder may revoke the credential themselves. */
    holderRevocable: boolean;
};

/** Registers a credential entry for a holder key. Only the registry's issuer account may do this. */
export async function registerCredential(input: RegisterCredentialInput): Promise<TxResult> {
    assertKey('holderPubKey', input.holderPubKey);
    const c = await registryContract(input.registry);
    const { address, signer } = senderParts(input.issuerAccount);
    const credInfo: CIS4.CredentialInfo = {
        holderPubKey: input.holderPubKey.toLowerCase(),
        holderRevocable: input.holderRevocable,
        validFrom: Timestamp.fromDate(input.validFrom),
        validUntil: input.validUntil ? Timestamp.fromDate(input.validUntil) : undefined,
        metadataUrl: { url: input.metadataUrl },
    };
    const energy = await energyFor(() => c.dryRun.registerCredential(address, credInfo), 'registerCredential');
    const hash = await submit(input.issuerAccount, updateTx(c.createRegisterCredential({ energy }, credInfo), energy, signer));
    const { summary: _s, ...res } = await waitFinalized(hash);
    return res;
}

export type RevokeAsIssuerInput = {
    registry: RegistryAddress;
    issuerAccount: Sender;
    holderPubKey: string;
    reason?: string;
};

/** Revokes a credential as the issuer. */
export async function revokeAsIssuer(input: RevokeAsIssuerInput): Promise<TxResult> {
    assertKey('holderPubKey', input.holderPubKey);
    const c = await registryContract(input.registry);
    const { address, signer } = senderParts(input.issuerAccount);
    const key = input.holderPubKey.toLowerCase();
    const energy = await energyFor(() => c.dryRun.revokeCredentialAsIssuer(address, key, input.reason), 'revokeCredentialIssuer');
    const hash = await submit(input.issuerAccount, updateTx(c.createRevokeCredentialAsIssuer({ energy }, key, input.reason), energy, signer));
    const { summary: _s, ...res } = await waitFinalized(hash);
    return res;
}

export type RevokeAsHolderInput = {
    registry: RegistryAddress;
    /** Any account willing to submit (and pay for) the transaction. */
    sender: Sender;
    /** The holder's key pair: the holder signs the revocation, the sender only relays it. */
    holder: Ed25519Key;
    reason?: string;
};

/** Revokes a credential with the holder's own key (only for credentials registered as holder-revocable). */
export async function revokeAsHolder(input: RevokeAsHolderInput): Promise<TxResult> {
    assertKey('holder.public', input.holder.public);
    const c = await registryContract(input.registry);
    const { address, signer } = senderParts(input.sender);
    const holderSigner = new Web3IdSigner(input.holder.secret, input.holder.public.toLowerCase());
    const entry = await withRetry(() => c.credentialEntry(holderSigner.pubKey));
    if (!entry.credentialInfo.holderRevocable) throw new Error('credential is not holder-revocable');
    const nonce = entry.revocationNonce;
    // The signed revocation message expires together with the transaction carrying it.
    const expiry = TransactionExpiry.futureMinutes(5);
    const expiryDate = TransactionExpiry.toDate(expiry);
    const energy = await energyFor(
        () => c.dryRun.revokeCredentialAsHolder(address, holderSigner, nonce, expiryDate, input.reason),
        'revokeCredentialHolder'
    );
    const tx = await c.createRevokeCredentialAsHolder({ energy }, holderSigner, nonce, expiryDate, input.reason);
    const hash = await submit(input.sender, updateTx(tx, energy, signer), expiry);
    const { summary: _s, ...res } = await waitFinalized(hash);
    return res;
}

const STATUS_NAMES: Record<CIS4.CredentialStatus, CredentialStatusName> = {
    [CIS4.CredentialStatus.Active]: 'Active',
    [CIS4.CredentialStatus.Revoked]: 'Revoked',
    [CIS4.CredentialStatus.Expired]: 'Expired',
    [CIS4.CredentialStatus.NotActivated]: 'NotActivated',
};

export const statusName = (s: CIS4.CredentialStatus): CredentialStatusName => STATUS_NAMES[s];

/** Current status of a credential. Throws if the registry has no entry for the key. */
export async function credentialStatus(registry: RegistryAddress, holderPubKey: HexString): Promise<CredentialStatusName> {
    assertKey('holderPubKey', holderPubKey);
    const c = await registryContract(registry);
    return statusName(await withRetry(() => c.credentialStatus(holderPubKey.toLowerCase())));
}

export type CredentialEntryView = {
    holderPubKey: string;
    holderRevocable: boolean;
    validFrom: Date;
    validUntil?: Date;
    metadataUrl: string;
    schemaUrl: string;
    revocationNonce: bigint;
};

/** The registry entry for a credential. Throws if the registry has no entry for the key. */
export async function credentialEntry(registry: RegistryAddress, holderPubKey: HexString): Promise<CredentialEntryView> {
    assertKey('holderPubKey', holderPubKey);
    const c = await registryContract(registry);
    const e = await withRetry(() => c.credentialEntry(holderPubKey.toLowerCase()));
    return {
        holderPubKey: e.credentialInfo.holderPubKey,
        holderRevocable: e.credentialInfo.holderRevocable,
        validFrom: Timestamp.toDate(e.credentialInfo.validFrom),
        validUntil: e.credentialInfo.validUntil ? Timestamp.toDate(e.credentialInfo.validUntil) : undefined,
        metadataUrl: e.credentialInfo.metadataUrl.url,
        schemaUrl: e.schemaRef.url,
        revocationNonce: e.revocationNonce,
    };
}
