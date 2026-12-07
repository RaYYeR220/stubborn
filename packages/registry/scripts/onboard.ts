// Onboards the Stubborn agents into the Concordium Agent Registry on testnet. Idempotent: every step
// first reads chain state and the saved state in secrets/agents/<slug>.json, and only acts on a gap.
//
// Per agent: agent key K -> payment wallet (owner identity, credential 1) + faucet -> CIS-8 binding of K
// -> register (pre-mint card) -> setMetadata(role) -> setExternalReference(K) -> setAgentWallet
// -> final card with token id written to apps/web/public/agents/<slug>.json
// Then: public index -> (optional) deploy -> wait until served bytes match -> setAgentURI -> deepCheck.
//
// Usage: pnpm --filter @stubborn/registry onboard [--deploy] [--only <slug>] [--no-crosscheck] [--no-sponsor] [--base <url>]

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TransactionHash, deserializeCIS2EventsFromSummary } from '@concordium/web-sdk';
import { TESTNET, explorer, grpc } from '@stubborn/chain';
import {
  accountExists,
  balanceMicroCcd,
  deployAccountFromIdentity,
  deriveAccountKeys,
  faucet,
  loadPersona,
  personaSender,
  readJson,
  writeJson,
  type Persona,
} from '../src/accounts.ts';
import { AGENTS, agentSecretsPath, type AgentSecrets, type AgentSpec, type PublicAgentEntry, type PublicAgentIndex } from '../src/agents.ts';
import { agentWalletCanonicalBytes, cis8CanonicalBytes } from '../src/canonical.ts';
import { PUBLIC_BASE_URL, buildCardBytes, cardUrlOf, stubbornCardInput } from '../src/card.ts';
import { badgeOf, caip10Contract, caip19Badge, hex, tokenIdFromEventHex } from '../src/codec.ts';
import { AGENT_KEY_BINDING, CHAIN_ID, REGISTRY } from '../src/constants.ts';
import { generateAgentKey } from '../src/keys.ts';
import { mcpCall } from '../src/mcp.ts';
import {
  accountIdentity,
  agentByExternalKey,
  agentOf,
  agentWallet,
  agentWalletNonce,
  cis8OwnerOfKey,
  deepCheck,
  describeCredential,
  fetchCard,
  formatChecks,
  hostedBadgeCheck,
  type DeepCheckReport,
  type HostedBadgeVerdict,
} from '../src/read.ts';
import { agentExternalKey, cis8Register, register, setAgentURI, setAgentWallet, setExternalReference, setMetadata, type WriteResult } from '../src/write.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(here, '../../..');
const WEB_DIR = path.join(REPO, 'apps/web');
const PUBLIC_AGENTS_DIR = path.join(WEB_DIR, 'public/agents');

const argv = process.argv.slice(2);
const flag = (name: string) => argv.includes(`--${name}`);
const option = (name: string) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const DEPLOY = flag('deploy');
const CROSSCHECK = !flag('no-crosscheck');
const SPONSOR = !flag('no-sponsor');
const BASE = option('base') ?? PUBLIC_BASE_URL;
const ONLY = option('only');

const sponsorNotes = new Set<string>();
let sponsoredCount = 0;
let selfPaidCount = 0;

function makeLog(slug: string) {
  return (msg: string) => console.log(`[${slug.padEnd(15)}] ${msg}`);
}

function record(state: AgentSecrets, step: string, res: WriteResult, log: (m: string) => void) {
  state.txs[step] = res.txHash;
  if (res.sponsored) sponsoredCount++;
  else selfPaidCount++;
  if (res.sponsorNote) sponsorNotes.add(res.sponsorNote);
  log(`${step}: ${res.sponsored ? 'sponsored' : 'self-paid'} ${explorer.tx(res.txHash)}`);
}

function save(state: AgentSecrets) {
  state.updatedAt = new Date().toISOString();
  writeJson(agentSecretsPath(state.slug), state);
}

/** Looks up the token id minted by a register transaction we submitted earlier. */
async function tokenFromRegisterTx(txHash: string): Promise<bigint | null> {
  try {
    const st = await grpc().getBlockItemStatus(TransactionHash.fromHexString(txHash));
    if (st.status !== 'finalized') {
      const out = await grpc().waitForTransactionFinalization(TransactionHash.fromHexString(txHash), 120_000);
      return mintedToken(out.summary);
    }
    return mintedToken(st.outcome.summary);
  } catch {
    return null;
  }
}
function mintedToken(summary: any): bigint | null {
  if (!summary) return null;
  const mint: any = deserializeCIS2EventsFromSummary(summary).find((e: any) => e.type === 1); // CIS-2 Mint
  return mint ? tokenIdFromEventHex(mint.tokenId) : null;
}

/** Phase 1: everything up to the final card file, for one agent. */
async function prepare(spec: AgentSpec) {
  const log = makeLog(spec.slug);
  const persona: Persona = loadPersona(spec.persona);
  const owner = persona.account.address;
  const sender = personaSender(persona);
  const ownerName = persona.attributes.firstName;
  const opts = { sponsor: SPONSOR };

  let state = readJson<AgentSecrets>(agentSecretsPath(spec.slug));
  if (!state) {
    state = { slug: spec.slug, role: spec.role, persona: spec.persona, owner, key: generateAgentKey(), txs: {}, updatedAt: '' };
    save(state);
    log(`new agent key K ${state.key.solanaAddress}`);
  }
  if (state.owner !== owner) throw new Error(`${spec.slug}: saved owner ${state.owner} differs from persona ${owner}`);
  const extKey = agentExternalKey(state.key.publicKeyHex);

  // Payment wallet: a separate account from the owner's identity (credential index 1).
  if (!state.wallet) {
    const derived = deriveAccountKeys(persona, 1);
    log('opening payment wallet (credential 1 of the owner identity)');
    const acc = await deployAccountFromIdentity(persona, 1);
    if (acc.verifyKey !== derived.verifyKey) throw new Error('derived wallet key mismatch');
    state.wallet = { address: acc.address, credId: acc.credId, credNumber: 1, signKey: acc.signKey, verifyKey: acc.verifyKey, deployTx: acc.txHash };
    state.txs.walletDeploy = acc.txHash;
    save(state);
    log(`wallet ${acc.address} ${explorer.tx(acc.txHash)}`);
  } else if (!(await accountExists(state.wallet.address))) {
    throw new Error(`${spec.slug}: saved wallet ${state.wallet.address} is not on chain`);
  }
  if (!state.wallet.fundingTx) {
    const drop = await faucet(state.wallet.address);
    state.wallet.fundingTx = drop.txHash;
    state.txs.walletFaucet = drop.txHash;
    save(state);
    log(`wallet funded from faucet ${explorer.tx(drop.txHash)}`);
  }

  // CIS-8: bind K to the owner account.
  const binding = await cis8OwnerOfKey(extKey);
  if (binding?.status === 'Active' && binding.owner === owner) {
    log('CIS-8 binding of K present');
  } else if (binding?.status === 'Active') {
    throw new Error(`${spec.slug}: K is bound to another account ${binding.owner}`);
  } else {
    if (CROSSCHECK) {
      const remote = await mcpCall<{ bytes_hex: string }>('build_cis8_canonical_bytes', {
        concordium_account: owner,
        external_namespace: extKey.namespace,
        external_key_namespace: extKey.namespace,
        external_key_type: extKey.keyType,
        external_public_key_hex: extKey.publicKeyHex,
        proof_scheme: AGENT_KEY_BINDING.proofScheme,
      });
      const local = hex(cis8CanonicalBytes({ account: owner, key: extKey, proofScheme: AGENT_KEY_BINDING.proofScheme }));
      if (remote.bytes_hex !== local) throw new Error(`${spec.slug}: CIS-8 canonical bytes differ from the registry service`);
    }
    const res = await cis8Register(sender, state.key, { agent: spec.slug, uses: 'cis8004-reference web3id-holder http-signature' }, opts);
    record(state, 'cis8Register', res, log);
    save(state);
  }

  // CIS-8004: register (pre-mint card), recovering a token minted by an earlier interrupted run.
  let tokenId: bigint | null = state.tokenId ? BigInt(state.tokenId) : null;
  if (tokenId === null && state.pendingRegisterTx) {
    tokenId = await tokenFromRegisterTx(state.pendingRegisterTx);
    if (tokenId !== null) state.txs.register = state.pendingRegisterTx;
  }
  if (tokenId === null) {
    const existing = await agentByExternalKey(extKey);
    if (existing && existing.owner === owner) tokenId = existing.tokenId;
  }
  if (tokenId === null) {
    const preMint = buildCardBytes(stubbornCardInput({ slug: spec.slug, role: spec.role, ownerName, owner, agentKey: state.key, tokenId: null, baseUrl: BASE }));
    const res = await register(
      sender,
      { agentUri: cardUrlOf(spec.slug, BASE), metadataHashHex: preMint.sha256, externalKey: extKey },
      {
        ...opts,
        onSubmitted: (tx) => {
          state!.pendingRegisterTx = tx;
          save(state!);
        },
      }
    );
    tokenId = res.tokenId;
    record(state, 'register', res, log);
    log(`registered token ${tokenId} badge ${res.badge}`);
  }
  state.tokenId = tokenId.toString();
  state.badge = badgeOf(tokenId);
  delete state.pendingRegisterTx;
  save(state);

  let agent = await agentOf(tokenId);
  if (!agent) throw new Error(`${spec.slug}: token ${tokenId} not found`);
  if (agent.owner !== owner) throw new Error(`${spec.slug}: token ${tokenId} is owned by ${agent.owner}`);
  if (agent.status !== 'Active') throw new Error(`${spec.slug}: token ${tokenId} is revoked`);

  // On-chain role, readable without fetching the card.
  if (agent.metadata.role !== hex(new TextEncoder().encode(spec.role))) {
    record(state, 'setMetadata', await setMetadata(sender, tokenId, 'role', spec.role, opts), log);
    save(state);
  }

  // External reference to K (register sets it; this repairs it after a transfer or manual change).
  const ref = agent.externalReference;
  if (!ref || ref.publicKeyHex !== extKey.publicKeyHex || ref.namespace !== extKey.namespace || ref.contract.index !== REGISTRY.cis8.index) {
    record(state, 'setExternalReference', await setExternalReference(sender, tokenId, extKey, opts), log);
    save(state);
  }

  // Payment wallet: owner signs the transaction, the wallet signs the canonical message.
  if ((await agentWallet(tokenId)) !== state.wallet.address) {
    const deadlineMs = Date.now() + 10 * 60_000;
    if (CROSSCHECK) {
      const nonce = (await agentWalletNonce(tokenId)) ?? 0n;
      const remote = await mcpCall<any>('set_agent_wallet_canonical_bytes', {
        token_id: tokenId.toString(),
        new_wallet: state.wallet.address,
        deadline_unix_ms: deadlineMs,
      });
      const remoteHex: string = remote.bytes_hex;
      const local = hex(agentWalletCanonicalBytes({ tokenId, owner, newWallet: state.wallet.address, nonce, deadlineMs }));
      if (remoteHex !== local) throw new Error(`${spec.slug}: setAgentWallet message differs from the registry service`);
    }
    const res = await setAgentWallet(sender, tokenId, { address: state.wallet.address, signKeyHex: state.wallet.signKey }, { ...opts, deadlineMs });
    record(state, 'setAgentWallet', res, log);
    save(state);
  }

  // Final card with the token id, wallet and K.
  const final = buildCardBytes(
    stubbornCardInput({ slug: spec.slug, role: spec.role, ownerName, owner, wallet: state.wallet.address, tokenId, agentKey: state.key, baseUrl: BASE })
  );
  fs.mkdirSync(PUBLIC_AGENTS_DIR, { recursive: true });
  const file = path.join(PUBLIC_AGENTS_DIR, `${spec.slug}.json`);
  const current = fs.existsSync(file) ? fs.readFileSync(file) : undefined;
  if (!current || !Buffer.from(final.bytes).equals(current)) fs.writeFileSync(file, final.bytes);
  state.card = { url: cardUrlOf(spec.slug, BASE), sha256: final.sha256 };
  save(state);
  agent = await agentOf(tokenId);
  log(`card ${state.card.url} sha256 ${final.sha256.slice(0, 16)}…`);
  return { spec, state, persona, name: final.card.name as string, agent: agent! };
}

type Prepared = Awaited<ReturnType<typeof prepare>>;

async function writePublicIndex(prepared: Prepared[]) {
  const file = path.join(PUBLIC_AGENTS_DIR, 'index.json');
  const prev = readJson<PublicAgentIndex>(file);
  const entries = new Map<string, PublicAgentEntry>((prev?.agents ?? []).map((a) => [a.slug, a]));
  for (const p of prepared) {
    const s = p.state;
    const id = await accountIdentity(s.owner);
    entries.set(s.slug, {
      slug: s.slug,
      role: s.role,
      name: p.name,
      tokenId: s.tokenId!,
      badge: s.badge!,
      tokenAddress: caip19Badge(s.badge!),
      owner: s.owner,
      ownerIdentityProvider: describeCredential(id.credentials[0]),
      wallet: s.wallet!.address,
      agentKey: { publicKey: s.key.publicKeyHex, solanaAddress: s.key.solanaAddress, did: s.key.did, cis8Namespace: AGENT_KEY_BINDING.namespace },
      card: s.card!,
      explorer: { owner: explorer.account(s.owner), wallet: explorer.account(s.wallet!.address), registry: explorer.instance(REGISTRY.cis8004.index) },
    });
  }
  const order = AGENTS.map((a) => a.slug);
  const index: PublicAgentIndex = {
    network: 'testnet',
    chain: CHAIN_ID,
    registries: { cis8004: caip10Contract(REGISTRY.cis8004), cis8: caip10Contract(REGISTRY.cis8) },
    updatedAt: new Date().toISOString(),
    agents: [...entries.values()].sort((a, b) => order.indexOf(a.slug) - order.indexOf(b.slug)),
  };
  // Keep the file stable when nothing but the timestamp would change.
  if (prev && JSON.stringify({ ...prev, updatedAt: '' }) === JSON.stringify({ ...index, updatedAt: '' })) return;
  fs.writeFileSync(file, JSON.stringify(index, null, 2) + '\n');
}

function deploy() {
  console.log('deploying apps/web to production…');
  const r = spawnSync('vercel', ['deploy', '--prod', '--yes', '--scope', 'rayyer'], { cwd: WEB_DIR, shell: true, stdio: 'inherit', timeout: 280_000 });
  if (r.status !== 0) throw new Error(`vercel deploy failed (${r.status ?? r.signal})`);
}

async function waitServed(prepared: Prepared[], timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  const pending = new Set(prepared.map((p) => p.state.slug));
  while (pending.size && Date.now() < deadline) {
    for (const p of prepared) {
      if (!pending.has(p.state.slug)) continue;
      const card = await fetchCard(`${p.state.card!.url}?t=${Date.now()}`);
      if (card.sha256 === p.state.card!.sha256) pending.delete(p.state.slug);
    }
    if (pending.size) await new Promise((r) => setTimeout(r, 8000));
  }
  return pending;
}

async function anchor(p: Prepared) {
  const log = makeLog(p.state.slug);
  const served = await fetchCard(p.state.card!.url);
  if (served.sha256 !== p.state.card!.sha256) throw new Error(`${p.state.slug}: served card does not match the local bytes`);
  const agent = await agentOf(BigInt(p.state.tokenId!));
  if (agent?.agentUri === p.state.card!.url && agent.metadataHashHex === served.sha256) {
    log('card anchored on chain');
    return;
  }
  const res = await setAgentURI(personaSender(p.persona), BigInt(p.state.tokenId!), { agentUri: p.state.card!.url, metadataHashHex: served.sha256 }, { sponsor: SPONSOR });
  record(p.state, 'setAgentURI', res, log);
  save(p.state);
}

async function main() {
  const specs = AGENTS.filter((a) => !ONLY || a.slug === ONLY);
  if (!specs.length) throw new Error(`unknown agent ${ONLY}`);
  console.log(`Agent Registry onboarding on ${TESTNET.name}: CIS-8004 <${REGISTRY.cis8004.index},0>, CIS-8 <${REGISTRY.cis8.index},0>`);

  // Owner accounts differ per agent, so agents are prepared in parallel without nonce clashes.
  const prepared = await Promise.all(specs.map(prepare));
  await writePublicIndex(prepared);

  if (DEPLOY) deploy();
  const stale = await waitServed(prepared, DEPLOY ? 300_000 : 15_000);
  if (stale.size) {
    console.log(`\nServed cards are not current yet for: ${[...stale].join(', ')}.`);
    console.log('Deploy apps/web (or rerun with --deploy), then rerun this script to anchor the card hashes.');
  }
  await Promise.all(prepared.filter((p) => !stale.has(p.state.slug)).map(anchor));

  // Verification: our deep check from finalised chain state, then the hosted checker as a second opinion.
  const reports: [Prepared, DeepCheckReport, HostedBadgeVerdict][] = [];
  for (const p of prepared) {
    const s = p.state;
    const report = await deepCheck(s.badge!, {
      expectHolderKey: s.key.publicKeyHex,
      expectPayTo: s.wallet!.address,
      expectOwner: s.owner,
      expectOwnerKind: s.role === 'box-office' ? 'business' : 'personal',
      requireSeparateWallet: true,
    });
    const hosted = await hostedBadgeCheck(s.badge!);
    reports.push([p, report, hosted]);
  }

  console.log('\n=== Agents');
  for (const [p, report, hosted] of reports) {
    const s = p.state;
    const bal = await balanceMicroCcd(s.wallet!.address);
    console.log(
      [
        `${s.slug}  token ${s.tokenId}  badge ${s.badge}`,
        `  owner   ${s.owner}  ${explorer.account(s.owner)}`,
        `  wallet  ${s.wallet!.address}  (${Number(bal) / 1e6} CCD)  ${explorer.account(s.wallet!.address)}`,
        `  key K   ${s.key.solanaAddress}  (${s.key.did})`,
        `  card    ${s.card!.url}  sha256 ${s.card!.sha256}`,
        `  deep    ${report.ok ? 'PASS' : 'FAIL'} ${report.checks.filter((c) => c.ok).length}/${report.checks.length} at block ${report.blockHash?.slice(0, 12)}…`,
        `  hosted  ${hosted.ok ? 'badge_valid' : `NOT valid (${hosted.error ?? hosted.issues.map((i) => i.message).join('; ')})`}`,
        ...Object.entries(s.txs).map(([step, tx]) => `  tx      ${step.padEnd(20)} ${explorer.tx(tx)}`),
      ].join('\n')
    );
    console.log(formatChecks(report.checks).replace(/^/gm, '    '));
  }
  console.log(`\nregistry ${explorer.instance(REGISTRY.cis8004.index)}  key registry ${explorer.instance(REGISTRY.cis8.index)}`);
  console.log(`transactions this run: ${sponsoredCount} sponsored, ${selfPaidCount} self-paid`);
  for (const note of sponsorNotes) console.log(`sponsor fallback: ${note}`);

  const allOk = reports.every(([, r, h]) => r.ok && h.ok) && stale.size === 0;
  process.exit(allOk ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
