/**
 * Snapshots the live box office into results/: the attack scoreboard, the book's totals, the agents and the
 * anchors. The README's numbers are rendered from these files (render-readme.ts), so nothing in it is typed by hand.
 *   pnpm snapshot            (reads https://34-88-95-218.sslip.io unless API_URL is set)
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const API = (process.env.API_URL ?? 'https://34-88-95-218.sslip.io').replace(/\/+$/, '');
const out = join(import.meta.dirname, '..', 'results');
mkdirSync(out, { recursive: true });

const get = async (path: string) => {
  const res = await fetch(`${API}${path}`);
  if (!res.ok) throw new Error(`${path}: ${res.status}`);
  return res.json();
};

const [scoreboard, stats, boxOffice, personas, anchors] = await Promise.all([
  get('/api/scoreboard'), get('/api/stats'), get('/api/box-office'), get('/api/personas'), get('/api/anchors'),
]);
const at = new Date().toISOString();
writeFileSync(join(out, 'scoreboard.json'), JSON.stringify({ at, source: `${API}/api/scoreboard`, ...scoreboard }, null, 2) + '\n');
writeFileSync(join(out, 'stats.json'), JSON.stringify({ at, source: `${API}/api/stats`, ...stats }, null, 2) + '\n');
writeFileSync(
  join(out, 'deployment.json'),
  JSON.stringify(
    {
      at,
      network: boxOffice.network,
      agentRegistry: { cis8004: '<12802,0>', cis8: '<12801,0>' },
      credentialRegistries: boxOffice.registries,
      boxOffice: { agentId: boxOffice.agentId, badge: boxOffice.badge, wallet: boxOffice.wallet, issuerPublicKey: boxOffice.issuerPublicKey, receiptKey: boxOffice.receiptKey },
      fans: personas.map((p: any) => ({ agentId: p.agentId, badge: p.badge, wallet: p.wallet, card: p.card, verifiedFan: p.fan?.credentialTx ?? null, tickets: p.tickets.length })),
      anchors: anchors.anchors.filter((a: any) => a.tx).map((a: any) => ({ batch: `${a.first_seq}-${a.last_seq}`, root: a.root, tx: a.tx })),
    },
    null,
    2,
  ) + '\n',
);
console.log(`results written: stubborn ${scoreboard.stubborn.refused}/${scoreboard.stubborn.of}, badge-only lets ${scoreboard.badgeOnly.letThrough} through; ${stats.sold} sold, ${stats.refusals} refusals, ${stats.anchors} anchors`);
