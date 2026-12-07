/**
 * The demo fans and their agents. Each fan is a real testnet identity with its own agent in the Agent Registry,
 * a separate payment wallet and a mandate the owner set. Their agents keep their credentials and tickets in the
 * agent's own store; the box office never sees a holder key.
 */
import { join } from 'node:path';
import { buildBasicAccountSigner } from '@concordium/web-sdk';
import { loadAgentSecrets, loadPersona } from '@stubborn/registry';
import { FanAgent, FileStore, softwareOwner, type Mandate, type Step } from '@stubborn/agent-kit';

export interface PersonaInfo {
  slug: string;
  persona: string;
  label: string;
  /** What the owner can prove (from their test identity), shown so a viewer knows what to expect. */
  owner: { adult: boolean; homeCountry: string };
  mandate: Mandate;
}

export const PERSONAS: PersonaInfo[] = [
  { slug: 'mikkel-agent', persona: 'fan-mikkel', label: 'Fan in Aarhus, 30', owner: { adult: true, homeCountry: 'DK' }, mandate: { maxPerTicket: 60_000_000n, maxTickets: 4, asset: 'CCD' } },
  { slug: 'sofie-agent', persona: 'fan-sofie', label: 'Fan in Malmö, 27', owner: { adult: true, homeCountry: 'SE' }, mandate: { maxPerTicket: 60_000_000n, maxTickets: 4, asset: 'CCD' } },
  { slug: 'teen-agent', persona: 'fan-teen', label: 'Fan in Odense, 16', owner: { adult: false, homeCountry: 'DK' }, mandate: { maxPerTicket: 60_000_000n, maxTickets: 2, asset: 'CCD' } },
];

export function personaInfo(slug: string): PersonaInfo {
  const p = PERSONAS.find((x) => x.slug === slug);
  if (!p) throw new Error(`unknown persona ${slug}`);
  return p;
}

export interface AgentContext {
  boxOfficeUrl: string;
  stateDir: string;
}

export function makeAgent(ctx: AgentContext, slug: string, onStep?: (s: Step) => void, overrides: Partial<ConstructorParameters<typeof FanAgent>[0]> = {}) {
  const info = personaInfo(slug);
  const s = loadAgentSecrets(slug);
  if (!s.wallet || !s.tokenId) throw new Error(`${slug} is not onboarded`);
  const agent = new FanAgent({
    boxOfficeUrl: ctx.boxOfficeUrl,
    agentId: s.tokenId,
    key: { secret: s.key.secretKeyHex, public: s.key.publicKeyHex },
    wallet: { address: s.wallet.address, signer: buildBasicAccountSigner(s.wallet.signKey) },
    store: new FileStore(join(ctx.stateDir, `${slug}.json`)),
    mandate: info.mandate,
    onStep,
    ...overrides,
  });
  return { agent, info, secrets: s, owner: softwareOwner(loadPersona(info.persona) as never) };
}

/** One run at a time per agent: a wallet signs one payment at a time, and a viewer sees one story at a time. */
const locks = new Map<string, Promise<unknown>>();
export async function exclusive<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(key) ?? Promise.resolve();
  const run = prev.catch(() => undefined).then(fn);
  locks.set(key, run);
  try {
    return await run;
  } finally {
    if (locks.get(key) === run) locks.delete(key);
  }
}
