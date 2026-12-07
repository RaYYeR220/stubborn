import { deserializeCIS2EventsFromSummary, type CIS2 } from '@concordium/web-sdk';
import { agentWalletCanonicalBytes, cis8CanonicalBytes, singleKeyAccountSignatures, type ExternalKey } from './canonical.ts';
import { badgeOf, parseBadge, tokenIdFromEventHex, tokenIdToHex } from './codec.ts';
import { AGENT_KEY_BINDING, AGENT_WALLET_KEY, REGISTRY } from './constants.ts';
import { submitUpdate, type Sender, type SubmitOptions, type TxResult } from './contract.ts';
import { ed25519Sign } from './keys.ts';
import { agentOf, agentWalletNonce } from './read.ts';

// CIS2.EventType.Mint; the enum is only exported as a type.
const CIS2_MINT = 1 as CIS2.EventType.Mint;

export type WriteResult = TxResult & { sponsorNote?: string };
type TokenInput = bigint | number | string;

const some = <T>(v: T | undefined | null) => (v === undefined || v === null ? { None: [] } : { Some: [v] });
const bytesParam = (b: Uint8Array) => [...b];
const hashParam = (h: string | undefined | null) => {
  if (h === undefined || h === null) return { None: [] };
  if (!/^[0-9a-fA-F]{64}$/.test(h)) throw new Error('metadata hash must be 32 bytes of hex');
  return { Some: [bytesParam(Buffer.from(h, 'hex'))] };
};
const valueBytes = (v: Uint8Array | string) => (typeof v === 'string' ? new TextEncoder().encode(v) : v);

const cis8Key = (k: ExternalKey) => ({ key_type: k.keyType, namespace: k.namespace, public_key: bytesParam(Buffer.from(k.publicKeyHex, 'hex')) });
const externalRefParam = (k: ExternalKey | null | undefined) =>
  some(k ? { contract_address: { index: REGISTRY.cis8.index, subindex: REGISTRY.cis8.subindex }, kind: { Cis8: [cis8Key(k)] } } : null);

/** The CIS-8 external key K of an agent, in the shape both registries use. */
export const agentExternalKey = (publicKeyHex: string): ExternalKey => ({
  namespace: AGENT_KEY_BINDING.namespace,
  keyType: AGENT_KEY_BINDING.keyType,
  publicKeyHex,
});

/** Mints a new agent NFT to `sender`. Returns the new token id and badge. */
export async function register(
  sender: Sender,
  args: {
    agentUri?: string;
    metadataHashHex?: string;
    externalKey?: ExternalKey;
    initialMetadata?: Record<string, Uint8Array | string>;
  },
  opts?: SubmitOptions
): Promise<WriteResult & { tokenId: bigint; badge: string }> {
  for (const k of Object.keys(args.initialMetadata ?? {}))
    if (k === AGENT_WALLET_KEY) throw new Error(`"${AGENT_WALLET_KEY}" is reserved; use setAgentWallet`);
  const param = {
    agent_uri: some(args.agentUri),
    external_reference: externalRefParam(args.externalKey),
    initial_metadata: Object.entries(args.initialMetadata ?? {}).map(([key, value]) => ({ key, value: bytesParam(valueBytes(value)) })),
    metadata_hash: hashParam(args.metadataHashHex),
  };
  const res = await submitUpdate('cis8004', 'register', param, sender, opts);
  const mint = deserializeCIS2EventsFromSummary(res.summary).find((e): e is CIS2.MintEvent => e.type === CIS2_MINT);
  if (!mint) throw new Error(`register ${res.txHash} finalized without a CIS-2 mint event`);
  const tokenId = tokenIdFromEventHex(mint.tokenId);
  return { ...res, tokenId, badge: badgeOf(tokenId) };
}

/** Updates the card URL and/or its hash. Omitted fields stay unchanged. */
export async function setAgentURI(
  sender: Sender,
  token: TokenInput,
  args: { agentUri?: string; metadataHashHex?: string },
  opts?: SubmitOptions
): Promise<WriteResult> {
  const param = {
    agent_uri: some(args.agentUri),
    metadata_hash: hashParam(args.metadataHashHex),
    token_id: tokenIdToHex(parseBadge(token).tokenId),
  };
  return submitUpdate('cis8004', 'setAgentURI', param, sender, opts);
}

export async function setMetadata(
  sender: Sender,
  token: TokenInput,
  key: string,
  value: Uint8Array | string,
  opts?: SubmitOptions
): Promise<WriteResult> {
  if (key === AGENT_WALLET_KEY) throw new Error(`"${AGENT_WALLET_KEY}" is reserved; use setAgentWallet`);
  const param = { key, token_id: tokenIdToHex(parseBadge(token).tokenId), value: bytesParam(valueBytes(value)) };
  return submitUpdate('cis8004', 'setMetadata', param, sender, opts);
}

/** Points the agent at a CIS-8 binding (which must already exist), or clears it with `null`. */
export async function setExternalReference(
  sender: Sender,
  token: TokenInput,
  key: ExternalKey | null,
  opts?: SubmitOptions
): Promise<WriteResult> {
  const param = { external_reference: externalRefParam(key), token_id: tokenIdToHex(parseBadge(token).tokenId) };
  return submitUpdate('cis8004', 'setExternalReference', param, sender, opts);
}

/**
 * Binds a payment wallet to the agent. Two authorisations: the owner (`sender`) signs the transaction,
 * the wallet account signs the 162-byte canonical message with its own account key, proving control.
 */
export async function setAgentWallet(
  sender: Sender,
  token: TokenInput,
  wallet: { address: string; signKeyHex: string },
  opts?: SubmitOptions & { deadlineMs?: number }
): Promise<WriteResult & { message: Uint8Array }> {
  const { tokenId } = parseBadge(token);
  const agent = await agentOf(tokenId);
  if (!agent) throw new Error(`no agent with token id ${tokenId}`);
  if (agent.owner !== sender.address) throw new Error(`setAgentWallet must be sent by the owner ${agent.owner}`);
  const nonce = (await agentWalletNonce(tokenId)) ?? 0n;
  const deadlineMs = opts?.deadlineMs ?? Date.now() + 10 * 60_000;
  const message = agentWalletCanonicalBytes({ tokenId, owner: agent.owner, newWallet: wallet.address, nonce, deadlineMs });
  const signature = singleKeyAccountSignatures(ed25519Sign(wallet.signKeyHex, message));
  const param = {
    deadline: new Date(deadlineMs).toISOString(),
    new_wallet: wallet.address,
    signature: bytesParam(signature),
    token_id: tokenIdToHex(tokenId),
  };
  return { ...(await submitUpdate('cis8004', 'setAgentWallet', param, sender, opts)), message };
}

/** Marks the agent Revoked; clears its external reference and wallet. Irreversible. */
export async function revoke(sender: Sender, token: TokenInput, reason?: string, opts?: SubmitOptions): Promise<WriteResult> {
  return submitUpdate('cis8004', 'revoke', { reason: some(reason), token_id: tokenIdToHex(parseBadge(token).tokenId) }, sender, opts);
}

/**
 * Registers an ed25519 key in CIS-8 under `sender`, proving control with a Solana-scheme signature
 * over the canonical bytes (which include `sender`, so the proof cannot be lifted to another account).
 */
export async function cis8Register(
  sender: Sender,
  key: { publicKeyHex: string; secretKeyHex: string },
  metadata: Record<string, string> = {},
  opts?: SubmitOptions & { externalKey?: ExternalKey }
): Promise<WriteResult & { canonical: Uint8Array }> {
  const externalKey = opts?.externalKey ?? agentExternalKey(key.publicKeyHex);
  const canonical = cis8CanonicalBytes({ account: sender.address, key: externalKey, proofScheme: AGENT_KEY_BINDING.proofScheme });
  const signature = ed25519Sign(key.secretKeyHex, canonical);
  const param = {
    external_key: cis8Key(externalKey),
    metadata: Object.entries(metadata).map(([k, value]) => ({ key: k, value })),
    proof: { scheme: AGENT_KEY_BINDING.proofScheme, signature: bytesParam(signature) },
  };
  return { ...(await submitUpdate('cis8', 'registerExternalKey', param, sender, opts)), canonical };
}

/** Revokes a CIS-8 binding owned by `sender`. */
export async function cis8Revoke(sender: Sender, key: ExternalKey, opts?: SubmitOptions): Promise<WriteResult> {
  return submitUpdate('cis8', 'revoke', { identifier: cis8Key(key) }, sender, opts);
}
