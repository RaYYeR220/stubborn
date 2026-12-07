/**
 * A2A endpoint named in each Agent Card (JSON-RPC over HTTP). GET returns the card; POST forwards `message/send`
 * to the box office or to the fan's agent.
 */
const API = (process.env.NEXT_PUBLIC_API_URL ?? 'https://34-88-95-218.sslip.io').replace(/\/+$/, '');
const AGENTS = new Set(['boxoffice-agent', 'mikkel-agent', 'sofie-agent', 'teen-agent']);

export async function GET(req: Request, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  if (!AGENTS.has(slug)) return Response.json({ error: 'unknown agent' }, { status: 404 });
  return Response.redirect(new URL(`/agents/${slug}.json`, req.url), 302);
}

export async function POST(req: Request, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  if (!AGENTS.has(slug)) return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32602, message: 'unknown agent' } }, { status: 404 });
  const target = slug === 'boxoffice-agent' ? `${API}/a2a` : `${API}/api/a2a/${slug}`;
  const res = await fetch(target, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': req.headers.get('x-forwarded-for') ?? '' },
    body: await req.text(),
    signal: AbortSignal.timeout(280_000),
  });
  return new Response(await res.text(), { status: res.status, headers: { 'content-type': 'application/json' } });
}

export const maxDuration = 300;
