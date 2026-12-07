export const API = (process.env.NEXT_PUBLIC_API_URL ?? 'https://34-88-95-218.sslip.io').replace(/\/+$/, '');
export const EXPLORER = 'https://ccdexplorer.io/testnet';
export const explorerTx = (hash: string) => `${EXPLORER}/transaction/${hash}`;
export const explorerAccount = (addr: string) => `${EXPLORER}/account/${addr}`;
export const explorerInstance = (index: string | number) => `${EXPLORER}/instance/${index}/0`;

export type Step = {
  at: string;
  kind: 'check' | 'call' | 'pay' | 'refusal' | 'info' | 'error';
  title: string;
  detail?: string;
  ok?: boolean;
  link?: string;
  data?: unknown;
};

export type Check = { code: string; ok: boolean; detail: string };

export async function getJson<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${API}${path}`, { cache: 'no-store', ...init });
  if (!res.ok) throw new Error(`${path}: ${res.status}`);
  return (await res.json()) as T;
}

/** POSTs and reads a server-sent event stream, calling `onEvent` for each event as it arrives. */
export async function streamPost(path: string, body: unknown, onEvent: (event: string, data: unknown) => void, signal?: AbortSignal) {
  const res = await fetch(`${API}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal });
  if (res.status === 429) {
    onEvent('failed', { message: 'Too many runs from this address. Try again in a few minutes.' });
    return;
  }
  if (!res.ok || !res.body) {
    onEvent('failed', { message: `${res.status} ${await res.text().catch(() => '')}` });
    return;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buffer.indexOf('\n\n')) >= 0) {
      const chunk = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      let event = 'message';
      const data: string[] = [];
      for (const line of chunk.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
      }
      if (data.length) {
        try {
          onEvent(event, JSON.parse(data.join('\n')));
        } catch {
          onEvent(event, data.join('\n'));
        }
      }
    }
  }
}

export const short = (s: string, n = 6) => (s.length > n * 2 + 1 ? `${s.slice(0, n)}…${s.slice(-4)}` : s);

export function ccd(minor: string | number | bigint, decimals = 6) {
  const v = Number(minor) / 10 ** decimals;
  return `${v.toLocaleString('en-GB', { maximumFractionDigits: 2 })} CCD`;
}

export const TAGS: Record<string, string> = {
  'agent.registered': 'NO AGENT',
  'agent.active': 'REVOKED',
  'agent.card': 'CARD',
  'agent.keyBinding': 'WRONG KEY',
  'agent.wallet': 'WALLET',
  'owner.identity': 'NO HUMAN',
  'fan.credential': 'PROOF',
  'fan.boundToAgent': 'COPIED',
  'zone.home': 'RESIDENCY',
  'zone.adult': 'AGE',
  'cap.perFan': 'CAP',
  'sale.open': 'CLOSED',
  'resale.holds': 'NOT HELD',
  'resale.price': 'OVER FACE',
  'stale-pass': 'STALE PASS',
  revoked: 'REVOKED',
  'already-entered': 'USED',
  'owner.kind': 'NOT A BUSINESS',
};
