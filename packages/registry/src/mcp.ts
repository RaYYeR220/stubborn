import { REGISTRY_SERVICE } from './constants.ts';

let rpcId = 0;

/**
 * Calls a tool on Concordium's hosted Agent Registry MCP service (plain JSON-RPC over HTTP).
 * Always targets testnet. The service is rate-limited per IP, so 429s are retried with backoff.
 */
export async function mcpCall<T = any>(tool: string, args: Record<string, unknown>, attempts = 4): Promise<T> {
  const body = JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name: tool, arguments: { network: 'testnet', ...args } } });
  let lastErr = '';
  for (let i = 0; i < attempts; i++) {
    const res = await fetch(REGISTRY_SERVICE.mcp, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body,
      signal: AbortSignal.timeout(30_000),
    });
    if (res.status === 429 || res.status >= 500) {
      lastErr = `HTTP ${res.status}`;
      const wait = Number(res.headers.get('retry-after') ?? 2 ** i * 2);
      await new Promise((r) => setTimeout(r, Math.min(wait, 60) * 1000));
      continue;
    }
    const j: any = await res.json();
    if (j.error) throw new Error(`${tool}: ${j.error.message ?? JSON.stringify(j.error)}`);
    const text: string = j.result?.content?.[0]?.text ?? '';
    if (j.result?.isError) throw new Error(`${tool}: ${text}`);
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new Error(`${tool}: ${text.slice(0, 300)}`);
    }
  }
  throw new Error(`${tool}: ${lastErr}`);
}
