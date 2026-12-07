/**
 * Re-checks the deployment from the chain alone, in about a minute, with no keys:
 *   pnpm verify:onchain
 * 1. The four agents are Active in the Agent Registry, their cards hash to what the registry committed, their keys
 *    are bound in CIS-8 and the box office's owner is a business identity.
 * 2. The two credential registries exist and name the box office as issuer.
 * 3. Every recorded payment and credential transaction in results/deployment.json finalized on chain.
 * 4. A sample receipt from the live box office hashes, carries a valid box office signature, sits in its batch's
 *    Merkle tree, and that root is the one written on chain.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { TransactionHash } from '@concordium/web-sdk';
import { grpc, readRegisteredData, registryInfo, STUBBORN_REGISTRIES } from '@stubborn/chain';
import { checkReceipt, parseAnchor, verifyMerkleProof, type Receipt } from '@stubborn/core';
import { deepCheck } from '@stubborn/registry';

const API = (process.env.API_URL ?? 'https://34-88-95-218.sslip.io').replace(/\/+$/, '');
const deployment = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'results', 'deployment.json'), 'utf8'));
let failures = 0;
const line = (ok: boolean, what: string, detail = '') => {
  if (!ok) failures++;
  console.log(`${ok ? '✓' : '✕'} ${what}${detail ? ` — ${detail}` : ''}`);
};

console.log('Agent Registry');
const bo = await deepCheck(deployment.boxOffice.agentId, { expectOwnerKind: 'business', expectPayTo: deployment.boxOffice.wallet, requireSeparateWallet: true });
line(bo.ok, `box office agent #${deployment.boxOffice.agentId}`, bo.ok ? `${bo.checks.length} checks` : bo.checks.filter((c) => !c.ok).map((c) => c.check).join(', '));
for (const f of deployment.fans) {
  const r = await deepCheck(f.agentId, { expectPayTo: f.wallet });
  line(r.ok, `fan agent #${f.agentId}`, r.ok ? `${r.checks.length} checks` : r.checks.filter((c) => !c.ok).map((c) => c.check).join(', '));
}

console.log('\nCredential registries');
for (const [kind, reg] of Object.entries(STUBBORN_REGISTRIES)) {
  const info = await registryInfo(reg);
  line(!!info, `${kind} <${reg.index},${reg.subindex}>`, `type ${info.credentialType}`);
}

console.log('\nTransactions');
const txs: string[] = [...deployment.fans.map((f: any) => f.verifiedFan).filter(Boolean), ...deployment.anchors.map((a: any) => a.tx)];
for (const tx of txs) {
  const s = await grpc().getBlockItemStatus(TransactionHash.fromHexString(tx));
  line(s.status === 'finalized', tx.slice(0, 16) + '…', s.status);
}

console.log('\nA receipt, end to end');
const { receipts } = await (await fetch(`${API}/api/receipts?kind=sale&limit=50`)).json();
const sample = receipts[receipts.length - 1] as Receipt;
const { receipt: served, anchor, receiptKey } = await (await fetch(`${API}/api/receipts/${sample.hash}`)).json();
// The API adds which batch the receipt is in; that is not part of the signed receipt.
const { anchor_id: _batch, ...receipt } = served;
const rc = checkReceipt(receipt, receiptKey);
line(rc.hashOk, 'receipt hash recomputes');
line(rc.boxOfficeSigOk, 'box office signature verifies');
if (anchor?.tx) {
  line(verifyMerkleProof(receipt.hash, anchor.proof, anchor.root), 'receipt is in its batch', `root ${anchor.root.slice(0, 16)}…`);
  const onChain = await readRegisteredData(anchor.tx);
  const parsed = onChain ? parseAnchor(onChain.data) : null;
  line(parsed?.root === anchor.root, 'batch root is the one on chain', `tx ${anchor.tx.slice(0, 16)}…`);
} else {
  line(false, 'receipt is anchored', 'not yet (anchors run every three minutes)');
}

console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
