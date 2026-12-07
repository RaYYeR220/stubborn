/**
 * Renders the README's numbers from results/*.json (written by snapshot-results.ts), between
 * `<!-- name:start -->` and `<!-- name:end -->` markers, so every figure traces to a recorded run.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
const read = (f: string) => JSON.parse(readFileSync(join(root, 'results', f), 'utf8'));
const scoreboard = read('scoreboard.json');
const stats = read('stats.json');

const TAG: Record<string, string> = {
  'agent.registered': 'not in the Agent Registry', 'agent.keyBinding': 'request not signed by the agent’s bound key', 'fan.boundToAgent': 'credential issued to another agent',
  'fan.credential': 'proof not made for this payment', 'agent.wallet': 'payer is not the agent’s registered wallet', 'zone.home': 'home end is for residents',
  'zone.adult': 'lounge is 18+', 'cap.perFan': 'more than four per fan', 'resale.price': 'above face value', 'stale-pass': 'pass from an earlier window',
  revoked: 'ticket revoked on resale', 'owner.kind': 'seller is not a verified business',
};

const blocks: Record<string, string> = {
  headline: `**${scoreboard.stubborn.refused} of ${scoreboard.stubborn.of} attacks refused before any money moved. A badge check alone lets ${scoreboard.badgeOnly.letThrough} of them through.**`,
  scoreboard: [
    '| Attack | Stubborn | Badge check only |',
    '|---|---|---|',
    ...scoreboard.attacks.map((a: any) => `| ${a.title} | refused by the ${a.by}: ${TAG[a.code] ?? a.code} | ${a.baseline.lets_through ? 'lets it through' : 'refuses'} |`),
    '',
    `<sub>Run against the live box office on Concordium testnet, ${scoreboard.at.slice(0, 16).replace('T', ' ')} UTC (\`results/scoreboard.json\`). Re-run any row from the Try it page.</sub>`,
  ].join('\n'),
  stats: `${stats.sold} tickets sold to verified fans’ agents · ${stats.resales} resold at face value · ${stats.entries} admitted at the gate · ${stats.refusals} attempts refused, each with a signed receipt · ${stats.anchors} receipt batches anchored on chain <sub>(\`results/stats.json\`, ${stats.at.slice(0, 10)})</sub>`,
};

const path = join(root, 'README.md');
let md = readFileSync(path, 'utf8');
for (const [name, body] of Object.entries(blocks)) {
  const re = new RegExp(`(<!-- ${name}:start -->)[\\s\\S]*?(<!-- ${name}:end -->)`);
  if (!re.test(md)) throw new Error(`README has no ${name} block`);
  md = md.replace(re, `$1\n${body}\n$2`);
}
writeFileSync(path, md);
console.log('README numbers rendered from results/');
