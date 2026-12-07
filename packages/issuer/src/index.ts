// Web3 ID credential issuance: holder/issuer key generation and issuer signatures over
// attribute commitments. The cryptography runs in WebAssembly built from crates/issuer
// (concordium_base), so commitments match what the Concordium prover and verifier expect.
import { createRequire } from 'node:module';

import {
    ContractAddress,
    type CryptographicParameters,
    verifyWeb3IdCredentialSignature,
} from '@concordium/web-sdk';

import {
    type AttributeInput,
    type AttributeValues,
    attributesToJson,
    normalizeAttributes,
} from './attributes.ts';

export * from './attributes.ts';

type IssuerWasm = {
    newKey(): string;
    signCredential(requestJson: string): string;
};

const require = createRequire(import.meta.url);
const wasm: IssuerWasm = require('../wasm/stubborn_issuer.js');

/** Hex-encoded ed25519 key pair (32-byte secret, 32-byte public key). */
export type KeyPair = { secret: string; public: string };
/** A credential holder's key: the public half is the credential id in the registry. */
export type HolderKey = KeyPair;

export type RegistryRef = { index: bigint | number; subindex: bigint | number };

export type SignCredentialInput = {
    /** Chain cryptographic parameters (`grpc().getCryptographicParameters()`). */
    global: CryptographicParameters;
    /** Holder public key, hex. */
    holderId: string;
    /** The CIS-4 registry that will hold this credential. */
    registry: RegistryRef;
    /** Attribute values; numbers and Dates are normalised. */
    values: Record<string, AttributeInput>;
    /** Issuer commitment-signing secret key, hex. Its public key is the registry's issuer key. */
    issuerKey: string;
};

/** What the holder keeps, together with the values, to prove statements about the credential. */
export type SignedCredential = {
    /** Normalised attribute values that were committed to. */
    values: AttributeValues;
    /** Commitment randomness per attribute, hex. */
    randomness: Record<string, string>;
    /** Issuer signature over the commitments, holder key and registry, hex. */
    signature: string;
};

const HEX32 = /^[0-9a-fA-F]{64}$/;

function assertKey(label: string, hex: string) {
    if (!HEX32.test(hex)) throw new Error(`${label} must be 32 bytes of hex`);
}

/** Generates a fresh ed25519 key pair from the platform CSPRNG. */
export function newKeyPair(): KeyPair {
    return JSON.parse(wasm.newKey()) as KeyPair;
}

/** Generates a fresh credential holder key. */
export function newHolderKey(): HolderKey {
    return newKeyPair();
}

/**
 * Commits to the attribute values with fresh randomness and signs the commitments
 * as the issuer, binding them to the holder key and the registry address.
 */
export function signCredential(input: SignCredentialInput): SignedCredential {
    assertKey('holderId', input.holderId);
    assertKey('issuerKey', input.issuerKey);
    const values = normalizeAttributes(input.values);
    if (Object.keys(values).length === 0) throw new Error('a credential needs at least one attribute');
    const registry = { index: BigInt(input.registry.index), subindex: BigInt(input.registry.subindex) };

    const requestJson =
        `{"global":${JSON.stringify(input.global)}` +
        `,"holderId":${JSON.stringify(input.holderId.toLowerCase())}` +
        `,"registry":{"index":${registry.index},"subindex":${registry.subindex}}` +
        `,"values":${attributesToJson(values)}` +
        `,"issuerKey":${JSON.stringify(input.issuerKey)}}`;

    const out = JSON.parse(wasm.signCredential(requestJson)) as Omit<SignedCredential, 'values'>;
    return { values, randomness: out.randomness, signature: out.signature };
}

export type VerifyCredentialSignatureInput = {
    global: CryptographicParameters;
    holderId: string;
    registry: RegistryRef;
    values: AttributeValues;
    randomness: Record<string, string>;
    signature: string;
    /** The registry's issuer public key, hex. */
    issuerPublicKey: string;
};

/** Checks an issuer signature over a credential, e.g. when a holder receives a new credential. */
export function verifyCredentialSignature(input: VerifyCredentialSignatureInput): boolean {
    try {
        return verifyWeb3IdCredentialSignature({
            globalContext: input.global,
            signature: input.signature,
            values: input.values,
            randomness: input.randomness,
            holder: input.holderId,
            issuerPublicKey: input.issuerPublicKey,
            issuerContract: ContractAddress.create(BigInt(input.registry.index), BigInt(input.registry.subindex)),
        });
    } catch {
        return false;
    }
}
