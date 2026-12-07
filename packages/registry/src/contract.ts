import {
  AccountAddress,
  BlockHash,
  CcdAmount,
  ContractAddress,
  ContractName,
  Energy,
  EntrypointName,
  ReceiveName,
  Transaction,
  TransactionExpiry,
  TransactionHash,
  deserializeReceiveError,
  deserializeReceiveReturnValue,
  serializeUpdateContractParameters,
  type AccountSigner,
  type BlockItemSummary,
  type Parameter,
} from '@concordium/web-sdk';
import { grpc } from '@stubborn/chain';
import { bigintReplacer } from './codec.ts';
import { GENESIS_HASH_HEX, REGISTRY, REGISTRY_SERVICE } from './constants.ts';
import { SCHEMAS } from './schemas.ts';

export type RegistryContract = keyof typeof REGISTRY;

/** An account that signs and pays for (or, when sponsored, only signs) registry transactions. */
export type Sender = { address: string; signer: AccountSigner };

export type TxResult = {
  txHash: string;
  blockHash: string;
  sponsored: boolean;
  summary: BlockItemSummary;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const TRANSIENT = /UNAVAILABLE|ECONNRESET|DEADLINE_EXCEEDED|ETIMEDOUT|socket hang up|RST_STREAM/i;

/** Retries a node call on transient transport errors (the public testnet node drops connections now and then). */
export async function withRetry<T>(fn: () => Promise<T>, attempts = 4): Promise<T> {
  let last: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (e: any) {
      last = e;
      if (!TRANSIENT.test(`${e?.code ?? ''} ${e?.message ?? ''}`)) throw e;
      await sleep(500 * 2 ** i);
    }
  }
  throw last;
}

const toArrayBuffer = (u: Uint8Array) => u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength) as ArrayBuffer;

const contractAddress = (c: RegistryContract) => ContractAddress.create(REGISTRY[c].index, REGISTRY[c].subindex);
const contractName = (c: RegistryContract) => ContractName.fromString(REGISTRY[c].name);

export function encodeParam(c: RegistryContract, entrypoint: string, value: unknown): Parameter.Type {
  return serializeUpdateContractParameters(contractName(c), EntrypointName.fromString(entrypoint), value, SCHEMAS[c], undefined, true);
}

export class ContractRejectError extends Error {
  constructor(
    readonly entrypoint: string,
    readonly code: number | undefined,
    readonly reason: string
  ) {
    super(`${entrypoint} rejected: ${reason}${code !== undefined ? ` (${code})` : ''}`);
  }
}

function describeFailure(c: RegistryContract, entrypoint: string, result: any): ContractRejectError {
  const reason = result.reason;
  let name = reason?.tag ?? 'unknown';
  if (result.returnValue) {
    try {
      const decoded = deserializeReceiveError(
        toArrayBuffer(result.returnValue.buffer),
        SCHEMAS[c],
        contractName(c),
        EntrypointName.fromString(entrypoint)
      );
      name = typeof decoded === 'object' && decoded ? Object.keys(decoded)[0] : String(decoded);
    } catch {
      // Error type not described by the schema; fall back to the raw reject reason.
    }
  }
  return new ContractRejectError(entrypoint, reason?.rejectReason, name);
}

/** Calls a view entrypoint and decodes the return value with the pinned schema. */
export async function invokeView<T = any>(
  c: RegistryContract,
  entrypoint: string,
  param?: unknown,
  opts: { blockHash?: string } = {}
): Promise<T> {
  const parameter = param === undefined ? undefined : encodeParam(c, entrypoint, param);
  const result = await withRetry(() =>
    grpc().invokeContract(
      { contract: contractAddress(c), method: ReceiveName.fromString(`${REGISTRY[c].name}.${entrypoint}`), parameter },
      opts.blockHash ? BlockHash.fromHexString(opts.blockHash) : undefined
    )
  );
  if (result.tag !== 'success') throw describeFailure(c, entrypoint, result);
  if (!result.returnValue) throw new Error(`${entrypoint} returned no value`);
  return deserializeReceiveReturnValue(
    toArrayBuffer(result.returnValue.buffer),
    SCHEMAS[c],
    contractName(c),
    EntrypointName.fromString(entrypoint)
  ) as T;
}

/** Dry-runs an update as `sender` and returns the energy to reserve; throws the decoded contract error on reject. */
async function estimateEnergy(c: RegistryContract, entrypoint: string, sender: string, parameter: Parameter.Type) {
  const result = await withRetry(() =>
    grpc().invokeContract({
      invoker: AccountAddress.fromBase58(sender),
      contract: contractAddress(c),
      method: ReceiveName.fromString(`${REGISTRY[c].name}.${entrypoint}`),
      parameter,
      energy: Energy.create(500_000n),
    })
  );
  if (result.tag !== 'success') throw describeFailure(c, entrypoint, result);
  return Energy.create((result.usedEnergy.value * 13n) / 10n + 1_000n);
}

export type SponsorOutcome = { sponsored: true; txHash: string } | { sponsored: false; reason: string };

/**
 * Asks Concordium's registry sponsor service to co-sign and pay for the update. The service answers
 * with a partially signed v1 transaction carrying its sponsor signature; we add the sender signature.
 * Statuses the registry app treats as "not available" (400/403/404/422/503) fall back to self-paid.
 */
async function trySponsored(
  sender: Sender,
  payload: Parameters<typeof Transaction.updateContract>[0],
  energy: Energy.Type
): Promise<SponsorOutcome> {
  const { nonce } = await withRetry(() => grpc().getNextAccountNonce(AccountAddress.fromBase58(sender.address)));
  const body = JSON.stringify(
    {
      genesisHash: GENESIS_HASH_HEX,
      payload: JSON.parse(Transaction.toJSONString(Transaction.updateContract(payload, energy))),
      sender: sender.address,
      nonce: Number(nonce.value),
    },
    bigintReplacer
  );
  let res: Response;
  try {
    res = await fetch(REGISTRY_SERVICE.sponsor, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
      signal: AbortSignal.timeout(20_000),
    });
  } catch (e: any) {
    return { sponsored: false, reason: `sponsor unreachable: ${e?.message ?? e}` };
  }
  if (!res.ok) {
    const text = (await res.text()).slice(0, 200);
    if ([400, 403, 404, 422, 429, 503].includes(res.status)) return { sponsored: false, reason: `sponsor ${res.status}: ${text}` };
    throw new Error(`sponsor service failed (${res.status}): ${text}`);
  }
  const signable = Transaction.signableFromJSON(await res.json());
  const finalized = await Transaction.signAndFinalize(signable, sender.signer);
  const hash = await withRetry(() => grpc().sendTransaction(finalized), 2);
  return { sponsored: true, txHash: TransactionHash.toHexString(hash) };
}

async function sendSelfPaid(sender: Sender, payload: Parameters<typeof Transaction.updateContract>[0], energy: Energy.Type) {
  const address = AccountAddress.fromBase58(sender.address);
  let lastErr: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    const { nonce } = await withRetry(() => grpc().getNextAccountNonce(address));
    const signable = Transaction.updateContract(payload, energy)
      .addMetadata({ sender: address, nonce, expiry: TransactionExpiry.futureMinutes(10) })
      .build();
    const finalized = await Transaction.signAndFinalize(signable, sender.signer);
    try {
      return TransactionHash.toHexString(await grpc().sendTransaction(finalized));
    } catch (e: any) {
      lastErr = e;
      // Another process may have used the same nonce; take the next one and try again.
      if (!/nonce|duplicate/i.test(e?.message ?? '') && !TRANSIENT.test(`${e?.code ?? ''} ${e?.message ?? ''}`)) throw e;
      await sleep(1500);
    }
  }
  throw lastErr;
}

export type SubmitOptions = {
  /** Try the registry sponsor service first. Default true. */
  sponsor?: boolean;
  /** Called as soon as the transaction hash is known, before finalization. */
  onSubmitted?: (txHash: string, sponsored: boolean) => void;
};

/** Sends a registry update from `sender`, sponsored when the service accepts it, and waits for finalization. */
export async function submitUpdate(
  c: RegistryContract,
  entrypoint: string,
  param: unknown,
  sender: Sender,
  opts: SubmitOptions = {}
): Promise<TxResult & { sponsorNote?: string }> {
  const message = encodeParam(c, entrypoint, param);
  const energy = await estimateEnergy(c, entrypoint, sender.address, message);
  const payload = {
    amount: CcdAmount.zero(),
    address: contractAddress(c),
    receiveName: ReceiveName.fromString(`${REGISTRY[c].name}.${entrypoint}`),
    message,
  };

  let txHash: string;
  let sponsored = false;
  let sponsorNote: string | undefined;
  const viaSponsor = opts.sponsor === false ? undefined : await trySponsored(sender, payload, energy);
  if (viaSponsor?.sponsored) {
    txHash = viaSponsor.txHash;
    sponsored = true;
  } else {
    sponsorNote = viaSponsor?.reason;
    txHash = await sendSelfPaid(sender, payload, energy);
  }
  opts.onSubmitted?.(txHash, sponsored);

  const outcome = await withRetry(() => grpc().waitForTransactionFinalization(TransactionHash.fromHexString(txHash), 300_000));
  const summary = outcome.summary as any;
  if (!summary) throw new Error(`transaction ${txHash} finalized with an outcome this SDK cannot read`);
  if (summary.type === 'accountTransaction' && summary.transactionType === 'failed') {
    throw new ContractRejectError(entrypoint, summary.rejectReason?.rejectReason, JSON.stringify(summary.rejectReason, bigintReplacer));
  }
  return { txHash, blockHash: BlockHash.toHexString(outcome.blockHash), sponsored, summary, sponsorNote };
}
