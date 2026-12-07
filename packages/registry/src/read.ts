import net from 'node:net';
import dns from 'node:dns';
import https from 'node:https';
import { AccountAddress, BlockHash, ContractAddress } from '@concordium/web-sdk';
import { grpc } from '@stubborn/chain';
import { badgeOf, bytesFromDecoded, hex, optionOf, parseBadge, sha256Hex, tokenIdFromHex, tokenIdToHex, type ParsedBadge } from './codec.ts';
import { REGISTRY, REGISTRY_SERVICE, type ContractRef } from './constants.ts';
import { invokeView, withRetry, type RegistryContract } from './contract.ts';
import {
  evaluateDeepCheck,
  idpOf,
  summarize,
  type AccountIdentity,
  type AgentRecord,
  type Cis8Registration,
  type DeepCheckEvidence,
  type DeepCheckOptions,
  type DeepCheckReport,
  type ExternalKeyRef,
  type FetchedCard,
} from './deepcheck.ts';
import type { ExternalKey } from './canonical.ts';

export * from './deepcheck.ts';

type ReadOpts = { blockHash?: string };
type TokenInput = bigint | number | string;

const tokenOf = (input: TokenInput) => parseBadge(input).tokenId;

function decodeExternalReference(raw: any): ExternalKeyRef | undefined {
  const ref = optionOf<any>(raw);
  const key = ref?.kind?.Cis8?.[0];
  if (!ref || !key) return undefined;
  return {
    contract: { index: BigInt(ref.contract_address.index), subindex: BigInt(ref.contract_address.subindex) },
    namespace: key.namespace,
    keyType: key.key_type,
    publicKeyHex: hex(bytesFromDecoded(key.public_key)),
  };
}

function decodeAgent(raw: any): AgentRecord | null {
  const a = optionOf<any>(raw);
  if (!a) return null;
  const tokenId = tokenIdFromHex(a.token_id);
  const hash = optionOf<any[]>(a.metadata_hash);
  return {
    tokenId,
    badge: badgeOf(tokenId),
    owner: a.owner_account,
    agentUri: optionOf<string>(a.agent_uri),
    metadataHashHex: hash ? hex(bytesFromDecoded(hash)) : undefined,
    externalReference: decodeExternalReference(a.external_reference),
    agentWallet: optionOf<string>(a.agent_wallet),
    status: 'Active' in a.status ? 'Active' : 'Revoked',
    metadata: Object.fromEntries((a.on_chain_metadata ?? []).map((m: any) => [m.key, hex(bytesFromDecoded(m.value))])),
    registeredAt: a.registered_at,
    revokedAt: optionOf<string>(a.revoked_at),
    revocationReason: optionOf<string>(a.revocation_reason),
  };
}

/** Full CIS-8004 record for a token id or badge, or null when no agent exists. */
export async function agentOf(token: TokenInput, opts: ReadOpts = {}): Promise<AgentRecord | null> {
  return decodeAgent(await invokeView('cis8004', 'agentOf', tokenIdToHex(tokenOf(token)), opts));
}

const toCis8KeyParam = (key: ExternalKey) => ({
  key_type: key.keyType,
  namespace: key.namespace,
  public_key: [...Buffer.from(key.publicKeyHex, 'hex')],
});

/** The agent that references a CIS-8 key, or null. */
export async function agentByExternalKey(key: ExternalKey, opts: ReadOpts = {}): Promise<AgentRecord | null> {
  const param = {
    contract_address: { index: REGISTRY.cis8.index, subindex: REGISTRY.cis8.subindex },
    kind: { Cis8: [toCis8KeyParam(key)] },
  };
  return decodeAgent(await invokeView('cis8004', 'agentByExternalReference', param, opts));
}

/** CIS-2 balance of `account` for the agent NFT: 1 for the current owner, 0 otherwise. */
export async function cis2BalanceOf(token: TokenInput, account: string, opts: ReadOpts = {}): Promise<bigint> {
  const res = await invokeView<string[]>(
    'cis8004',
    'balanceOf',
    [{ address: { Account: [account] }, token_id: tokenIdToHex(tokenOf(token)) }],
    opts
  );
  return BigInt(res[0]);
}

/** Current owner, confirmed against the CIS-2 ledger. */
export async function ownerOf(token: TokenInput, opts: ReadOpts = {}): Promise<string | null> {
  const agent = await agentOf(token, opts);
  if (!agent) return null;
  return (await cis2BalanceOf(token, agent.owner, opts)) === 1n ? agent.owner : null;
}

export async function statusOf(token: TokenInput, opts: ReadOpts = {}): Promise<'Active' | 'Revoked' | null> {
  return (await agentOf(token, opts))?.status ?? null;
}

/** The agent's payment wallet (`getAgentWallet`), or null when unset. */
export async function agentWallet(token: TokenInput, opts: ReadOpts = {}): Promise<string | null> {
  return optionOf<string>(await invokeView('cis8004', 'getAgentWallet', tokenIdToHex(tokenOf(token)), opts)) ?? null;
}

/** The nonce the next setAgentWallet message must carry. */
export async function agentWalletNonce(token: TokenInput, opts: ReadOpts = {}): Promise<bigint | null> {
  const n = optionOf<bigint>(await invokeView('cis8004', 'getAgentWalletNonce', tokenIdToHex(tokenOf(token)), opts));
  return n === undefined ? null : BigInt(n);
}

export async function getMetadata(token: TokenInput, key: string, opts: ReadOpts = {}): Promise<Uint8Array | null> {
  const v = optionOf<any[]>(await invokeView('cis8004', 'getMetadata', { key, token_id: tokenIdToHex(tokenOf(token)) }, opts));
  return v ? bytesFromDecoded(v) : null;
}

/** CIS-8 binding for an external key (Active or Revoked), or null when the key was never registered. */
export async function cis8OwnerOfKey(key: ExternalKey, opts: ReadOpts = {}): Promise<Cis8Registration | null> {
  const r = optionOf<any>(await invokeView('cis8', 'ownerOfKey', { external_key: toCis8KeyParam(key) }, opts));
  if (!r) return null;
  return {
    owner: r.owner,
    status: 'Active' in r.status ? 'Active' : 'Revoked',
    proofScheme: r.proof_scheme,
    namespace: r.external_key.namespace,
    keyType: r.external_key.key_type,
    publicKeyHex: hex(bytesFromDecoded(r.external_key.public_key)),
    metadata: Object.fromEntries((r.metadata ?? []).map((m: any) => [m.key, m.value])),
    lastUpdated: r.last_updated,
  };
}

/** CIS-0 `supports` for the given standard ids. */
export async function supportsStandards(c: RegistryContract, ids: string[], opts: ReadOpts = {}): Promise<Record<string, boolean>> {
  const res = await invokeView<any[]>(c, 'supports', ids, opts);
  return Object.fromEntries(ids.map((id, i) => [id, !!res[i] && !('NoSupport' in res[i])]));
}

/** Module reference (hex) of the code a registry instance currently runs. */
export async function moduleRefOf(contract: ContractRef, opts: ReadOpts = {}): Promise<string> {
  const info = await withRetry(() =>
    grpc().getInstanceInfo(
      ContractAddress.create(contract.index, contract.subindex),
      opts.blockHash ? BlockHash.fromHexString(opts.blockHash) : undefined
    )
  );
  return info.sourceModule.moduleRef;
}

const MAX_CARD_BYTES = 512 * 1024;

/** Fetches an Agent Card and hashes the body exactly as served. */
/**
 * Fetches an Agent Card from the URL its registrant put on chain, without letting that URL reach anything it
 * should not: https only, every resolved address checked at connect time against private, loopback, link-local
 * and other non-public ranges (so a DNS answer cannot change between the check and the connection), redirects
 * refused, and the body read as a stream with a hard size cap.
 */
export async function fetchCard(url: string, timeoutMs = 10_000): Promise<FetchedCard> {
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return { url, status: 0, error: 'not a URL' };
  }
  if (target.protocol !== 'https:') return { url, status: 0, error: 'card URL must use https' };
  if (net.isIP(target.hostname.replace(/^\[|\]$/g, '')) && !isPublicAddress(target.hostname.replace(/^\[|\]$/g, ''))) {
    return { url, status: 0, error: 'card host is not a public address' };
  }
  return new Promise<FetchedCard>((resolve) => {
    let settled = false;
    const done = (r: FetchedCard) => {
      if (!settled) {
        settled = true;
        resolve(r);
      }
    };
    const req = https.get(
      target,
      {
        headers: { accept: 'application/json' },
        lookup: (hostname, options, cb) => {
          dns.lookup(hostname, { all: true }, (err, addresses) => {
            if (err) return (cb as (e: Error | null, a: string, f: number) => void)(err, '', 0);
            const list = addresses as dns.LookupAddress[];
            const bad = list.find((a) => !isPublicAddress(a.address));
            if (bad || list.length === 0) return (cb as (e: Error | null, a: string, f: number) => void)(new Error('card host is not a public address'), '', 0);
            if ((options as { all?: boolean }).all) return (cb as unknown as (e: null, a: dns.LookupAddress[]) => void)(null, list);
            (cb as (e: null, a: string, f: number) => void)(null, list[0].address, list[0].family);
          });
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.resume();
          return done({ url, status, error: 'redirects are not followed' });
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_CARD_BYTES) {
            req.destroy();
            return done({ url, status, error: `card larger than ${MAX_CARD_BYTES} bytes` });
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          const buf = new Uint8Array(Buffer.concat(chunks));
          let json: any;
          try {
            json = JSON.parse(Buffer.from(buf).toString('utf8'));
          } catch {
            json = undefined;
          }
          const ok = status >= 200 && status < 300;
          done({
            url,
            status,
            sha256: sha256Hex(buf),
            bytes: buf.length,
            contentType: (res.headers['content-type'] as string | undefined) ?? undefined,
            json,
            error: ok ? (json ? undefined : 'body is not JSON') : `HTTP ${status}`,
          });
        });
        res.on('error', () => done({ url, status, error: 'connection failed while reading the card' }));
      },
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      done({ url, status: 0, error: 'timed out fetching the card' });
    });
    req.on('error', (e) => done({ url, status: 0, error: /public address/.test(String(e?.message)) ? 'card host is not a public address' : 'could not fetch the card' }));
  });
}

const NON_PUBLIC = (() => {
  const b = new net.BlockList();
  for (const [a, p] of [
    ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
    ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
    ['224.0.0.0', 4], ['240.0.0.0', 4],
  ] as const) b.addSubnet(a, p, 'ipv4');
  for (const [a, p] of [['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['2001:db8::', 32], ['64:ff9b::', 96]] as const) b.addSubnet(a, p, 'ipv6');
  return b;
})();

/** True for addresses on the public internet only. */
export function isPublicAddress(address: string): boolean {
  const v = net.isIP(address);
  if (v === 4) return !NON_PUBLIC.check(address, 'ipv4');
  if (v === 6) {
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
    if (mapped) return isPublicAddress(mapped[1]);
    return !NON_PUBLIC.check(address, 'ipv6');
  }
  return false;
}

/** Fetches the agent's card and compares its hash with the on-chain anchor. */
export async function verifyAgentCard(token: TokenInput) {
  const agent = await agentOf(token);
  if (!agent?.agentUri) return { match: null as boolean | null, agent, card: undefined };
  const card = await fetchCard(agent.agentUri);
  return { match: !!card.sha256 && card.sha256 === agent.metadataHashHex, agent, card };
}

/** Identity providers and validity of an account's credentials, read from chain. */
export async function accountIdentity(address: string, opts: ReadOpts & { now?: Date } = {}): Promise<AccountIdentity> {
  let info;
  try {
    info = await withRetry(() =>
      grpc().getAccountInfo(AccountAddress.fromBase58(address), opts.blockHash ? BlockHash.fromHexString(opts.blockHash) : undefined)
    );
  } catch (e: any) {
    if (e?.code === 'NOT_FOUND' || /not found/i.test(e?.message ?? '')) return { address, exists: false, credentials: [] };
    throw e;
  }
  const now = opts.now ?? new Date();
  const ym = `${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
  const credentials = Object.entries(info.accountCredentials).map(([index, cred]: [string, any]) => {
    const c = cred.value.contents;
    const idp = idpOf(c.ipIdentity);
    return {
      index: Number(index),
      ipIdentity: c.ipIdentity,
      idpName: idp.name,
      kind: idp.kind,
      validTo: c.policy.validTo,
      createdAt: c.policy.createdAt,
      expired: c.policy.validTo < ym,
    };
  });
  return { address, exists: true, threshold: Number(info.accountThreshold), credentials };
}

async function capture<T>(fn: () => Promise<T>): Promise<[T | undefined, string | undefined]> {
  try {
    return [await fn(), undefined];
  } catch (e: any) {
    return [undefined, e?.message ?? String(e)];
  }
}

/** Gathers everything evaluateDeepCheck needs, with all chain reads pinned to one finalised block. */
const cache = new Map<string, { at: number; value: Promise<unknown> }>();
/** A short-lived cache for reads that cannot change between two purchases (failures are not cached). */
function cached<T>(key: string, ttlMs: number, read: () => Promise<T>): Promise<T> {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.value as Promise<T>;
  const value = read();
  cache.set(key, { at: Date.now(), value });
  value.catch(() => cache.delete(key));
  return value;
}

export async function gatherEvidence(input: TokenInput, opts: { fetchCard?: typeof fetchCard; now?: Date } = {}): Promise<DeepCheckEvidence> {
  const ev: DeepCheckEvidence = { input: String(input), now: opts.now ?? new Date() };
  let parsed: ParsedBadge;
  try {
    parsed = parseBadge(input);
  } catch (e: any) {
    ev.parseError = e?.message ?? String(e);
    return ev;
  }
  Object.assign(ev, { badge: parsed.badge, tokenId: parsed.tokenId, registry: parsed.registry });

  const status = await withRetry(() => grpc().getConsensusStatus());
  const at: ReadOpts = { blockHash: BlockHash.toHexString(status.lastFinalizedBlock) };
  ev.blockHash = at.blockHash;

  // Only the trusted registry's schema is known to us; any other contract fails the registry check.
  const isOurRegistry = parsed.registry.index === REGISTRY.cis8004.index && parsed.registry.subindex === REGISTRY.cis8004.subindex;
  // Contract-level facts (standards, module references) change only on a contract upgrade: cached briefly,
  // read concurrently with the agent's own record.
  const [standards, moduleRefs, agentRead] = await Promise.all([
    capture(() =>
      isOurRegistry
        ? cached(`standards:${parsed.registry.index}`, 300_000, () => supportsStandards('cis8004', ['CIS-0', 'CIS-2', 'CIS-8004'], at))
        : Promise.reject(new Error('unknown registry'))
    ),
    capture(() =>
      cached(`modules:${parsed.registry.index}`, 300_000, async () => ({
        cis8004: await moduleRefOf(parsed.registry, at),
        cis8: await moduleRefOf(REGISTRY.cis8, at),
      }))
    ),
    isOurRegistry ? capture(() => agentOf(parsed.tokenId, at)) : Promise.resolve<[AgentRecord | null | undefined, string | undefined]>([undefined, undefined]),
  ]);
  [ev.standards, ev.standardsError] = standards;
  [ev.moduleRefs, ev.moduleError] = moduleRefs;
  if (!isOurRegistry) return ev;
  [ev.agent, ev.agentError] = agentRead;
  const agent = ev.agent;
  if (!agent) return ev;

  const ref = agent.externalReference;
  const noRef = Promise.resolve<[Cis8Registration | null | undefined, string | undefined]>([undefined, undefined]);
  // Identity records of an account change rarely (new credentials, expiry by month): cached for a minute.
  const identityOf = (address: string) => cached(`identity:${address}`, 60_000, () => accountIdentity(address, { ...at, now: ev.now }));
  const [balance, binding, card, wallet, ownerId] = await Promise.all([
    capture(() => cis2BalanceOf(parsed.tokenId, agent.owner, at)),
    ref ? capture(() => cis8OwnerOfKey(ref, at)) : noRef,
    agent.agentUri ? (opts.fetchCard ?? fetchCard)(agent.agentUri) : Promise.resolve(undefined),
    capture(() => agentWallet(parsed.tokenId, at)),
    capture(() => identityOf(agent.owner)),
  ]);
  [ev.ownerBalance, ev.ownerBalanceError] = balance;
  [ev.cis8, ev.cis8Error] = binding;
  ev.card = card;
  [ev.wallet, ev.walletError] = wallet;
  [ev.ownerIdentity, ev.ownerIdentityError] = ownerId;
  if (ev.wallet && ev.wallet !== agent.owner) {
    [ev.walletIdentity, ev.walletIdentityError] = await capture(() => identityOf(ev.wallet!));
  }
  return ev;
}

/**
 * Everything a counterparty should establish before dealing with an agent, from finalised chain state:
 * the custody guide's seven verifier steps plus the owner's identity provider and validity, business vs
 * personal, a live re-read of the CIS-8 binding and the wallet's own identity backing.
 */
export async function deepCheck(badgeOrTokenId: TokenInput, opts: DeepCheckOptions = {}): Promise<DeepCheckReport> {
  const ev = await gatherEvidence(badgeOrTokenId);
  return summarize(ev, evaluateDeepCheck(ev, opts));
}

export type HostedBadgeVerdict = {
  ok: boolean;
  status: number;
  checks?: Record<string, boolean>;
  issues: { severity: string; field: string; message: string }[];
  raw?: any;
  error?: string;
};

/** Second opinion from Concordium's hosted badge checker (convenience, not authority). */
export async function hostedBadgeCheck(badgeOrTokenId: TokenInput, attempts = 4): Promise<HostedBadgeVerdict> {
  const { badge } = parseBadge(badgeOrTokenId);
  for (let i = 0; i < attempts; i++) {
    let res: Response;
    try {
      res = await fetch(`${REGISTRY_SERVICE.rest}/check-badge/${badge}`, { signal: AbortSignal.timeout(20_000) });
    } catch (e: any) {
      if (i === attempts - 1) return { ok: false, status: 0, issues: [], error: e?.message ?? String(e) };
      continue;
    }
    if (res.status === 429) {
      const wait = Number(res.headers.get('retry-after') ?? '5');
      await new Promise((r) => setTimeout(r, Math.min(Math.max(wait, 1), 60) * 1000));
      continue;
    }
    const body: any = await res.json().catch(() => undefined);
    if (!res.ok) return { ok: false, status: res.status, issues: [], raw: body, error: body?.message ?? `HTTP ${res.status}` };
    return { ok: body?.badge_valid === true, status: res.status, checks: body?.checks, issues: body?.issues ?? [], raw: body };
  }
  return { ok: false, status: 429, issues: [], error: 'rate limited' };
}
