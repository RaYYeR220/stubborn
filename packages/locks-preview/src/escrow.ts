// Match-day escrow on Protocol-Level Locks (PREVIEW: Concordium devnet-p11-3).
//
// The fan's money never leaves the fan's account. A lock earmarks part of the
// fan's PLT balance so that:
//   - it can only be paid to the box office (the lock's only recipient),
//   - only the fan's agent can pay it out (the Send capability),
//   - only the fan can fund or cancel it (Fund + Cancel),
//   - it stops being spendable at the lock expiry (kick-off).
// Cancelling the lock, or letting it expire, leaves the remaining tokens as
// ordinary available balance in the fan's account.
import {
    AccountAddress,
    TransactionHash,
    TransactionKindString,
    TransactionSummaryType,
    type AccountSigner,
} from '@concordium/web-sdk';
import {
    Cbor,
    CborAccountAddress,
    CborEpoch,
    CborMemo,
    Lock,
    LockConfig,
    LockId,
    LockMetadata,
    Token,
    TokenAmount,
    TokenId,
} from '@concordium/web-sdk/plt';

import { devnetClient, explorer } from './devnet.ts';

export type Party = { address: AccountAddress.Type; signer: AccountSigner };
type AddressLike = AccountAddress.Type | string;
type TokenLike = TokenId.Type | string;
type LockIdLike = LockId.Type | string;
type AmountLike = TokenAmount.Type | string | number;

export type TxResult = {
    txHash: string;
    explorerUrl: string;
    blockHash?: string;
    outcome: 'success' | 'rejected';
    rejectReason?: unknown;
    events: unknown[];
    energy?: bigint;
    elapsedMs: number;
};

export type EscrowView = {
    lockId: string;
    recipients: 'any' | string[];
    expiry: Date;
    grants: Array<{ account: string; roles: string[] }>;
    tokens: string[];
    keepAlive: boolean;
    memo?: unknown;
    metadata?: unknown;
    funds: Array<{ account: string; amounts: Array<{ token: string; amount: string }> }>;
};

export class EscrowRejectedError extends Error {
    constructor(
        readonly result: TxResult,
        what: string
    ) {
        super(`${what} was rejected on chain: ${stringify(result.rejectReason)} (${result.txHash})`);
        this.name = 'EscrowRejectedError';
    }
}

// ------------------------------------------------------------------ helpers

const toAddress = (a: AddressLike) => (typeof a === 'string' ? AccountAddress.fromBase58(a) : a);
const toTokenId = (t: TokenLike) => (typeof t === 'string' ? TokenId.fromString(t) : t);
const toLockId = (l: LockIdLike) => (typeof l === 'string' ? LockId.fromString(l) : l);

const decimalsCache = new Map<string, number>();
async function tokenDecimals(token: TokenId.Type) {
    const key = token.value;
    let d = decimalsCache.get(key);
    if (d === undefined) {
        d = (await Token.fromId(devnetClient(), token)).info.state.decimals;
        decimalsCache.set(key, d);
    }
    return d;
}

async function toAmount(token: TokenId.Type, amount: AmountLike) {
    if (TokenAmount.instanceOf(amount)) return amount;
    return TokenAmount.fromDecimal(String(amount), await tokenDecimals(token));
}

/** JSON with bigint, bytes and SDK value types rendered readably. */
export function stringify(value: unknown) {
    return JSON.stringify(value, (_k, v) => {
        if (typeof v === 'bigint') return v.toString();
        if (v instanceof Uint8Array) return Buffer.from(v).toString('hex');
        if (v && typeof v === 'object' && v.type === 'Buffer' && Array.isArray(v.data)) return Buffer.from(v.data).toString('hex');
        if (AccountAddress.instanceOf(v)) return AccountAddress.toBase58(v);
        if (CborAccountAddress.instanceOf(v)) return CborAccountAddress.toBase58(v);
        if (TokenAmount.instanceOf(v)) return TokenAmount.toDecimal(v).toFixed(v.decimals);
        if (TokenId.instanceOf(v)) return v.value;
        if (LockId.instanceOf(v)) return v.toString();
        return v;
    });
}

/** Decodes the CBOR details of a token-module reject reason when present. */
function describeReject(reason: any): unknown {
    if (!reason) return reason;
    const contents = reason.contents ?? reason;
    const details = contents?.details;
    if (details && Cbor.instanceOf?.(details)) {
        try {
            return { ...reason, contents: { ...contents, details: Cbor.decode(details) } };
        } catch {
            return reason;
        }
    }
    return reason;
}

/** Waits for finalization and classifies the outcome; does not throw on rejection. */
async function settle(hash: TransactionHash.Type, startedAt: number): Promise<TxResult> {
    const outcome = await devnetClient().waitForTransactionFinalization(hash, 180_000);
    const txHash = TransactionHash.toHexString(hash);
    const base = {
        txHash,
        explorerUrl: explorer.tx(txHash),
        blockHash: outcome.blockHash.toString(),
        elapsedMs: Date.now() - startedAt,
    };
    const summary: any = outcome.summary;
    if (summary.type !== TransactionSummaryType.AccountTransaction) {
        throw new Error(`Unexpected summary type ${summary.type} for ${txHash}`);
    }
    if (summary.transactionType === TransactionKindString.Failed) {
        return { ...base, outcome: 'rejected', rejectReason: describeReject(summary.rejectReason), events: [], energy: summary.energyCost?.value };
    }
    return { ...base, outcome: 'success', events: summary.events ?? [], energy: summary.energyCost?.value };
}

// ------------------------------------------------------------------ queries

/** Current lock state, or null once the lock has been cancelled or has expired and been removed. */
export async function lockInfo(lockId: LockIdLike): Promise<EscrowView | null> {
    let lock: Lock.Type;
    try {
        lock = await Lock.fromId(devnetClient(), toLockId(lockId));
    } catch (e: any) {
        if (e?.code === 'NOT_FOUND' || /not.?found/i.test(String(e?.message))) return null;
        throw e;
    }
    const info = lock.info;
    const cfg = info.config[LockConfig.Variant.SimpleV0];
    return {
        lockId: info.lock.toString(),
        recipients: cfg.recipients === 'any' ? 'any' : cfg.recipients.map((r) => CborAccountAddress.toBase58(r)),
        expiry: new Date(Number(cfg.expiry.expiry.expiryEpochSeconds) * 1000),
        grants: cfg.grants.map((g) => ({ account: CborAccountAddress.toBase58(g.account), roles: [...g.roles] })),
        tokens: cfg.tokens.map((t) => t.value),
        keepAlive: cfg.keepAlive ?? false,
        memo: cfg.memo === undefined ? undefined : CborMemo.parse(cfg.memo as CborMemo.Type),
        metadata: cfg.metadata === undefined ? undefined : LockMetadata.decode(cfg.metadata),
        funds: info.funds.map((f) => ({
            account: CborAccountAddress.toBase58(f.account),
            amounts: f.amounts.map((a) => ({
                token: a.token.value,
                amount: TokenAmount.toDecimal(a.amount).toFixed(a.amount.decimals),
            })),
        })),
    };
}

/** PLT balance split into what the account can spend freely and what locks control. */
export async function tokenBalance(account: AddressLike, token: TokenLike) {
    const tokenId = toTokenId(token);
    const info = await devnetClient().getAccountInfo(toAddress(account));
    const entry = info.accountTokens.find((t) => t.id.value === tokenId.value);
    const decimals = entry?.state.balance.decimals ?? (await tokenDecimals(tokenId));
    const fmt = (a: TokenAmount.Type) => TokenAmount.toDecimal(a).toFixed(decimals);
    if (!entry) return { balance: fmt(TokenAmount.zero(decimals)), available: fmt(TokenAmount.zero(decimals)), locked: fmt(TokenAmount.zero(decimals)), locks: [] };

    const state: any = entry.state.moduleState ? Cbor.decode(entry.state.moduleState) : {};
    const balance = entry.state.balance;
    const available: TokenAmount.Type = state.available ?? balance;
    const locked = TokenAmount.create(balance.value - available.value, decimals);
    return {
        balance: fmt(balance),
        available: fmt(available),
        locked: fmt(locked),
        locks: ((state.locks ?? []) as Array<{ lock: LockId.Type; amount: TokenAmount.Type }>).map((l) => ({
            lockId: l.lock.toString(),
            amount: fmt(l.amount),
        })),
    };
}

// ------------------------------------------------------------------ operations

/**
 * Creates the escrow and funds it in one TokenUpdate transaction signed by the owner.
 * recipients = [boxOffice]; grants: agent -> Send, owner -> Fund + Cancel.
 */
export async function createMatchEscrow(opts: {
    owner: Party;
    agent: AddressLike;
    boxOffice: AddressLike;
    token: TokenLike;
    amount: AmountLike;
    expiry: Date;
    memo?: string;
    metadata?: Record<string, unknown>;
}) {
    const startedAt = Date.now();
    const grpc = devnetClient();
    const token = toTokenId(opts.token);
    const amount = await toAmount(token, opts.amount);
    const config = LockConfig.simpleV0(
        [CborAccountAddress.fromAccountAddress(toAddress(opts.boxOffice))],
        CborEpoch.fromEpochSeconds(Math.floor(opts.expiry.getTime() / 1000)),
        [
            { account: CborAccountAddress.fromAccountAddress(toAddress(opts.agent)), roles: [LockConfig.SimpleV0Capability.Send] },
            {
                account: CborAccountAddress.fromAccountAddress(opts.owner.address),
                roles: [LockConfig.SimpleV0Capability.Fund, LockConfig.SimpleV0Capability.Cancel],
            },
        ],
        [token],
        false,
        opts.memo === undefined ? undefined : CborMemo.fromString(opts.memo),
        opts.metadata === undefined ? undefined : LockMetadata.encode(opts.metadata as LockMetadata.Type)
    );

    const submitted = await Lock.create(grpc, opts.owner.address, config).fund({ token, amount }).submit(opts.owner.signer);
    const result = await settle(submitted.transactionHash, startedAt);
    if (result.outcome !== 'success') throw new EscrowRejectedError(result, 'Escrow creation');
    const created: any = result.events.find((e: any) => e?.tag === 'LockCreated');
    if (!created) throw new Error(`No LockCreated event in ${result.txHash}`);
    const lockId: string = created.lockId.toString();
    return { lockId, ...result };
}

/**
 * The agent pays out of the escrow (LockSend). The tokens move from the owner's
 * locked balance straight to `to`; the chain refuses any `to` that is not a
 * lock recipient. With `validate` (default) the SDK checks capability,
 * recipient, expiry and locked amount before anything is submitted.
 */
export async function payFromEscrow(opts: {
    lockId: LockIdLike;
    agent: Party;
    to: AddressLike;
    amount: AmountLike;
    memo?: string;
    token?: TokenLike;
    source?: AddressLike;
    validate?: boolean;
}) {
    const startedAt = Date.now();
    const lock = await Lock.fromId(devnetClient(), toLockId(opts.lockId));
    const cfg = lock.info.config[LockConfig.Variant.SimpleV0];
    const token = opts.token !== undefined ? toTokenId(opts.token) : cfg.tokens[0];
    // The escrow is funded by its owner only, so the single funded account is the source.
    const source =
        opts.source !== undefined
            ? toAddress(opts.source)
            : (lock.info.funds[0]?.account ?? cfg.grants[cfg.grants.length - 1].account).address;
    const amount = await toAmount(token, opts.amount);

    const hash = await Lock.send(
        lock,
        opts.agent.address,
        {
            token,
            amount,
            source,
            recipient: toAddress(opts.to),
            ...(opts.memo !== undefined ? { memo: CborMemo.fromString(opts.memo) } : {}),
        },
        opts.agent.signer,
        undefined,
        { validate: opts.validate ?? true }
    );
    return settle(hash, startedAt);
}

/** The owner cancels the escrow: whatever is still locked becomes available again. */
export async function cancelEscrow(opts: { lockId: LockIdLike; owner: Party; memo?: string }) {
    const startedAt = Date.now();
    const lock = await Lock.fromId(devnetClient(), toLockId(opts.lockId));
    const hash =
        opts.memo === undefined
            ? await Lock.cancel(lock, opts.owner.address, opts.owner.signer, undefined, { validate: true })
            : await Lock.sendOperations(lock, opts.owner.address, { lockCancel: { lock: lock.info.lock, memo: CborMemo.fromString(opts.memo) } }, opts.owner.signer);
    const result = await settle(hash, startedAt);
    if (result.outcome !== 'success') throw new EscrowRejectedError(result, 'Escrow cancellation');
    return result;
}
