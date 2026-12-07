/**
 * A full match-day journey on testnet against a running box office:
 * Mikkel's agent enrols him, buys two home-end seats, makes a gate pass, then lists one seat at face value;
 * Sofie (lives in Sweden) tries to buy it and is refused the home end; Freja (16) is refused the 18+ lounge.
 */
import { join } from 'node:path';
import { buildBasicAccountSigner } from '@concordium/web-sdk';
import { loadAgentSecrets, loadPersona } from '@stubborn/registry';
import { FanAgent, FileStore, RefusalError, softwareOwner, type Step } from '../src/index.ts';

const BOX = process.env.BOX_OFFICE_URL ?? 'http://localhost:8787';
const STATE = process.env.AGENT_STATE_DIR ?? join(process.cwd(), '../../scratch-data/agents');

function agentFor(slug: string, persona: string) {
  const s = loadAgentSecrets(slug);
  const print = (st: Step) => console.log(`  [${slug}] ${st.ok === false ? '✗' : st.ok ? '✓' : '·'} ${st.title}${st.detail ? ` — ${st.detail}` : ''}${st.link ? `\n      ${st.link}` : ''}`);
  const agent = new FanAgent({
    boxOfficeUrl: BOX,
    agentId: s.tokenId!,
    key: { secret: s.key.secretKeyHex, public: s.key.publicKeyHex },
    wallet: { address: s.wallet!.address, signer: buildBasicAccountSigner(s.wallet!.signKey) },
    store: new FileStore(join(STATE, `${slug}.json`)),
    mandate: { maxPerTicket: 60_000_000n, maxTickets: 4, asset: 'CCD' },
    onStep: print,
  });
  return { agent, owner: softwareOwner(loadPersona(persona) as never) };
}

const step = async (title: string, fn: () => Promise<unknown>) => {
  console.log(`\n▶ ${title}`);
  const t = Date.now();
  try {
    const r = await fn();
    console.log(`  (${Date.now() - t} ms)`);
    return r;
  } catch (e) {
    if (e instanceof RefusalError) console.log(`  REFUSED ${e.refusal?.code}: ${e.refusal?.detail}${e.receipt ? ` (receipt ${e.receipt.slice(0, 12)}…)` : ''} (${Date.now() - t} ms)`);
    else console.log(`  ERROR ${(e as Error).message} (${Date.now() - t} ms)`);
    return null;
  }
};

const mikkel = agentFor('mikkel-agent', 'fan-mikkel');
const sofie = agentFor('sofie-agent', 'fan-sofie');
const teen = agentFor('teen-agent', 'fan-teen');
const [event] = await mikkel.agent.events();

for (const [name, a] of [['Mikkel', mikkel], ['Sofie', sofie], ['Freja', teen]] as const) {
  if (!a.agent.state.fan) await step(`${name}: enrol owner once`, () => a.agent.enroll(a.owner));
}
const bought = (await step('Mikkel: two seats in the home end', () => mikkel.agent.buy({ eventId: event.id, section: 'H1', quantity: 2 }))) as { tickets: { seat: unknown }[] } | null;
const t = mikkel.agent.state.tickets.find((x) => x.status === 'active');
if (t) {
  const pass = await mikkel.agent.gatePass(t.key.public, 'G1');
  await step('Gate G1 scans Mikkel’s pass', async () => console.log('  ', await (await fetch(`${BOX}/api/gate/G1/scan`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ eventId: pass.eventId, presentation: pass.presentation }) })).json()));
}
const second = mikkel.agent.state.tickets.find((x) => x.status === 'active' && x.key.public !== t?.key.public);
let listing: { id: string } | null = null;
if (second) {
  await step('Mikkel: list a seat ABOVE face value', () => mikkel.agent.listForResale(second.key.public, 999_000_000n));
  listing = (await step('Mikkel: list it at face value', () => mikkel.agent.listForResale(second.key.public, 24_500_000n))) as { id: string } | null;
}
if (listing) await step('Sofie (lives in Sweden) tries to buy the home-end seat', () => sofie.agent.buyResale(listing!.id));
await step('Sofie buys on the side instead', () => sofie.agent.buy({ eventId: event.id, section: 'S2', quantity: 1 }));
await step('Freja (16) tries the 18+ lounge', () => teen.agent.buy({ eventId: event.id, section: 'L1', quantity: 1 }));
console.log('\nstats', await (await fetch(`${BOX}/api/stats`)).json());
process.exit(0);
