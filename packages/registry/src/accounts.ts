// Test personas and their extra accounts. A Concordium identity can open several accounts, each from
// its own credential index; an agent that moves value gets a separate payment account from its
// owner's identity, so the owner account (the agent's governance root) never holds working funds.
// Testnet only.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AccountAddress,
  AttributesKeys,
  BlockHash,
  ConcordiumHdWallet,
  TransactionExpiry,
  TransactionHash,
  buildBasicAccountSigner,
  createCredentialPayloadNoSeed,
  getAccountAddress,
  serializeCredentialDeploymentPayload,
  signCredentialTransaction,
  type CredentialInputNoSeed,
  type IdentityObjectV1,
} from '@concordium/web-sdk';
import { TESTNET, grpc } from '@stubborn/chain';
import { withRetry, type Sender } from './contract.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
export const SECRETS_DIR = process.env.STUBBORN_SECRETS_DIR ?? path.resolve(here, '../../../secrets');

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export type Persona = {
  name: string;
  seedPhrase: string;
  identityProviderIndex: number;
  identityIndex: number;
  identity: { identityObject: { v: number; value: IdentityObjectV1 } };
  attributes: Record<string, string>;
  account: { address: string; credId: string };
  signKey: string;
};

export function loadPersona(name: string): Persona {
  return JSON.parse(fs.readFileSync(path.join(SECRETS_DIR, `${name}.json`), 'utf8'));
}

export function personaSender(p: Pick<Persona, 'account' | 'signKey'>): Sender {
  return { address: p.account.address, signer: buildBasicAccountSigner(p.signKey) };
}

export function readJson<T>(file: string): T | undefined {
  return fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as T) : undefined;
}

/** Writes JSON atomically (temp file + rename) so a crash never leaves a half-written secrets file. */
export function writeJson(file: string, data: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2) + '\n');
  fs.renameSync(tmp, file);
}

async function ipInfo(ipIdentity: number) {
  const ips: any[] = await (await fetch(`${TESTNET.walletProxy}/v2/ip_info`)).json();
  const ip = ips.find((x) => x.ipInfo.ipIdentity === ipIdentity);
  if (!ip) throw new Error(`identity provider ${ipIdentity} not listed by the wallet proxy`);
  return ip as { ipInfo: any; arsInfos: Record<string, any> };
}

export type DerivedAccount = {
  credNumber: number;
  address: string;
  credId: string;
  signKey: string;
  verifyKey: string;
  txHash: string;
  blockHash: string;
};

/** Address and keys of the account at `credNumber` of the persona's identity, without touching the chain. */
export function deriveAccountKeys(p: Persona, credNumber: number) {
  const wallet = ConcordiumHdWallet.fromSeedPhrase(p.seedPhrase, 'Testnet');
  const ip = p.identityProviderIndex;
  return {
    wallet,
    signKey: wallet.getAccountSigningKey(ip, p.identityIndex, credNumber).toString('hex'),
    verifyKey: wallet.getAccountPublicKey(ip, p.identityIndex, credNumber).toString('hex'),
  };
}

/** Opens another account from the persona's identity (credential deployment) and waits for finalization. */
export async function deployAccountFromIdentity(p: Persona, credNumber: number): Promise<DerivedAccount> {
  if (credNumber < 1) throw new Error('credential 0 is the persona account itself');
  const ip = await ipInfo(p.identityProviderIndex);
  const global = await withRetry(() => grpc().getCryptographicParameters());
  const { wallet, signKey, verifyKey } = deriveAccountKeys(p, credNumber);
  const idx = p.identityIndex;
  const attributeRandomness: Record<string, string> = {};
  for (const k of Object.keys(AttributesKeys).filter((k) => isNaN(Number(k))))
    attributeRandomness[k] = wallet
      .getAttributeCommitmentRandomness(p.identityProviderIndex, idx, credNumber, AttributesKeys[k as keyof typeof AttributesKeys])
      .toString('hex');

  const input: CredentialInputNoSeed = {
    revealedAttributes: [],
    idObject: p.identity.identityObject.value,
    globalContext: global,
    credNumber,
    ipInfo: ip.ipInfo,
    arsInfos: ip.arsInfos,
    attributeRandomness: attributeRandomness as any,
    credentialPublicKeys: { keys: { 0: { schemeId: 'Ed25519', verifyKey } }, threshold: 1 },
    idCredSec: wallet.getIdCredSec(p.identityProviderIndex, idx).toString('hex'),
    prfKey: wallet.getPrfKey(p.identityProviderIndex, idx).toString('hex'),
    sigRetrievelRandomness: wallet.getSignatureBlindingRandomness(p.identityProviderIndex, idx).toString('hex'),
  };
  const expiry = TransactionExpiry.fromDate(new Date(Date.now() + 360_000));
  const payload = createCredentialPayloadNoSeed(input, expiry);
  const signature = await signCredentialTransaction(payload, signKey);
  const raw = serializeCredentialDeploymentPayload([signature], payload);
  const hash = await grpc().sendCredentialDeploymentTransaction(raw, expiry);
  const outcome = await withRetry(() => grpc().waitForTransactionFinalization(hash, 180_000));
  if ((outcome.summary as any).type !== 'accountCreation') throw new Error(`credential deployment did not create an account`);
  return {
    credNumber,
    address: AccountAddress.toBase58(getAccountAddress(payload.unsignedCdi.credId)),
    credId: payload.unsignedCdi.credId,
    signKey,
    verifyKey,
    txHash: TransactionHash.toHexString(hash),
    blockHash: BlockHash.toHexString(outcome.blockHash),
  };
}

export async function accountExists(address: string): Promise<boolean> {
  try {
    await withRetry(() => grpc().getAccountInfo(AccountAddress.fromBase58(address)));
    return true;
  } catch (e: any) {
    if (e?.code === 'NOT_FOUND' || /not found/i.test(e?.message ?? '')) return false;
    throw e;
  }
}

export async function balanceMicroCcd(address: string): Promise<bigint> {
  const info = await withRetry(() => grpc().getAccountInfo(AccountAddress.fromBase58(address)));
  return info.accountAmount.microCcdAmount;
}

async function waitFinalizedAnywhere(hash: string, timeoutMs = 180_000) {
  const th = TransactionHash.fromHexString(hash);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const st = await grpc().getBlockItemStatus(th);
      if (st.status === 'finalized') return BlockHash.toHexString(st.outcome.blockHash);
    } catch (e: any) {
      if (e?.code !== 'NOT_FOUND' && !/UNAVAILABLE|ECONNRESET/.test(`${e?.code} ${e?.message}`)) throw e;
    }
    await sleep(2000);
  }
  throw new Error(`transaction ${hash} not finalized after ${timeoutMs} ms`);
}

/** A faucet drop to `address` already recorded by the wallet proxy, if any. */
export async function findFaucetDrop(address: string): Promise<{ txHash: string; blockHash: string } | null> {
  const j: any = await (await fetch(`${TESTNET.walletProxy}/v1/accTransactions/${address}`)).json();
  const tx = j.transactions?.find(
    (t: any) => t.details?.type === 'transfer' && t.details?.transferDestination === address && t.details?.transferAmount === '20000000000'
  );
  return tx ? { txHash: tx.transactionHash, blockHash: tx.blockHash } : null;
}

/** Testnet faucet: 20,000 test CCD, once per fresh account. */
export async function faucet(address: string): Promise<{ txHash: string; blockHash: string }> {
  const prior = await findFaucetDrop(address);
  if (prior) return prior;
  let lastErr = '';
  for (let i = 0; i < 6; i++) {
    const r = await fetch(`${TESTNET.walletProxy}/v0/testnetGTUDrop/${address}`, { method: 'PUT' });
    const text = await r.text();
    if (r.ok) {
      const { submissionId } = JSON.parse(text);
      return { txHash: submissionId, blockHash: await waitFinalizedAnywhere(submissionId) };
    }
    lastErr = `${r.status} ${text}`;
    await sleep(5000);
  }
  throw new Error(`faucet failed for ${address}: ${lastErr}`);
}
