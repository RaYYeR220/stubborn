'use client';
import { use, useEffect, useState } from 'react';
import { TAGS, explorerTx, getJson, short } from '@/lib/api';
import { ed25519Verify, merkleWalk, receiptHash } from '@/lib/verify';

type Proof = { side: 'L' | 'R'; hash: string }[];
type Data = {
  receipt: Record<string, any>;
  anchor: { id: number; root: string; tx: string | null; proof: Proof; explorer: string | null } | null;
  receiptKey: string;
};
type Chain = { onChain: { data: string; sender: string; blockHash: string } | null; parsed: { root: string; first: number; last: number } | null };

export default function ReceiptPage({ params }: { params: Promise<{ hash: string }> }) {
  const { hash } = use(params);
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [checks, setChecks] = useState<{ label: string; ok: boolean | null; detail: string }[]>([]);

  useEffect(() => {
    (async () => {
      try {
        const d = await getJson<Data>(`/api/receipts/${hash}`);
        setData(d);
        const r = d.receipt;
        const out: { label: string; ok: boolean | null; detail: string }[] = [];
        const recomputed = await receiptHash(r);
        out.push({ label: 'Hash matches the content', ok: recomputed === r.hash, detail: `recomputed ${short(recomputed, 8)}` });
        const bo = await ed25519Verify(d.receiptKey, r.hash, r.boxOfficeSig);
        out.push({ label: 'Signed by the box office', ok: bo, detail: bo === null ? 'this browser cannot check Ed25519' : `key ${short(d.receiptKey, 8)} (agent #1950’s registered key)` });
        if (r.agentSig && r.agent?.key) {
          const ag = await ed25519Verify(r.agent.key, r.hash, r.agentSig);
          out.push({ label: 'Countersigned by the agent', ok: ag, detail: `agent key ${short(r.agent.key, 8)}` });
        }
        if (d.anchor) {
          const root = await merkleWalk(r.hash, d.anchor.proof);
          out.push({ label: 'In the anchored batch', ok: root === d.anchor.root, detail: `Merkle root ${short(root, 8)}` });
          if (d.anchor.tx) {
            const chain = await getJson<Chain>(`/api/anchors/${d.anchor.id}/chain`);
            const okChain = chain.parsed?.root === root;
            out.push({ label: 'Root written on chain', ok: okChain, detail: chain.onChain ? `RegisterData by ${short(chain.onChain.sender, 6)} in block ${short(chain.onChain.blockHash, 6)}` : 'not found' });
          }
        } else {
          out.push({ label: 'Anchored on chain', ok: null, detail: 'waiting for the next batch (every few minutes)' });
        }
        setChecks(out);
      } catch (e) {
        setError((e as Error).message);
      }
    })();
  }, [hash]);

  const r = data?.receipt;
  const bad = r?.checks?.find((c: any) => !c.ok);
  return (
    <main className="page" style={{ maxWidth: 980 }}>
      <h1 className="h1">Receipt</h1>
      <p className="lede">Checked in your browser: the hash is recomputed, the signatures verified with the box office’s registered key, and the batch root compared with the one on chain.</p>
      {error ? <p className="small" style={{ color: 'var(--refuse)' }}>{error}</p> : null}
      {r ? (
        <div className="grid" style={{ gap: 16 }}>
          <div className="panel">
            <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
              {r.kind === 'refusal' ? <span className="tag">{TAGS[bad?.code] ?? 'REFUSED'}</span> : <span className="tag ok">{String(r.kind).toUpperCase()}</span>}
              <span className="mono small">#{r.seq} · {new Date(r.at).toUTCString()}</span>
              <span className="mono small muted">agent #{r.agent?.tokenId ?? '?'}</span>
              {r.seat ? <span className="small">{r.seat.section} · row {r.seat.row} · seat {r.seat.seat}</span> : null}
            </div>
            {bad ? <p className="small" style={{ marginBottom: 0 }}>{bad.detail}</p> : null}
            {r.payment ? <p className="small" style={{ marginBottom: 0 }}>Payment <a href={explorerTx(r.payment.tx)} target="_blank" rel="noreferrer">{short(r.payment.tx, 8)} ↗</a></p> : null}
          </div>

          <div className="panel">
            <h2 className="h2">Verification</h2>
            <ul className="steps">
              {checks.map((c) => (
                <li key={c.label}>
                  <span className={`mark ${c.ok === true ? 'ok' : c.ok === false ? 'no' : ''}`}>{c.ok === true ? '✓' : c.ok === false ? '✕' : '·'}</span>
                  <div><div className="title">{c.label}</div><div className="detail mono">{c.detail}</div></div>
                </li>
              ))}
            </ul>
            {data?.anchor?.explorer ? <p className="small"><a href={data.anchor.explorer} target="_blank" rel="noreferrer">anchor transaction ↗</a></p> : null}
          </div>

          {r.proof ? (
            <div className="panel">
              <h2 className="h2">What the agent proved</h2>
              <table className="t">
                <tbody>
                  <tr><th>Asked</th><td>reveal {r.proof.asked.reveal.join(', ')}{r.proof.asked.adult ? ' · prove 18+' : ''}{r.proof.asked.homeFan ? ' · prove home-country resident' : ''}</td></tr>
                  <tr><th>Proven</th><td className="mono small">{r.proof.proven.length ? r.proof.proven.map((p: any) => p.detail ?? `${p.type} ${p.attribute}`).join(' · ') : '—'}</td></tr>
                  <tr><th>Revealed</th><td className="mono small">{Object.entries(r.proof.revealed).map(([k, v]) => `${k}=${v}`).join(' · ')}</td></tr>
                  <tr><th>Not revealed</th><td className="small">{r.proof.notRevealed.join(', ') || '—'} · and nothing about the person: the credential never held a name, a date of birth or an address</td></tr>
                  <tr><th>Bound to</th><td className="mono small">challenge {short(r.proof.challenge, 10)} (this payment’s amount, payee, resource and nonce)</td></tr>
                </tbody>
              </table>
            </div>
          ) : null}

          <details className="panel">
            <summary className="small">Raw receipt</summary>
            <pre className="mono small" style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>{JSON.stringify(r, null, 2)}</pre>
          </details>
        </div>
      ) : !error ? <p className="muted">Loading…</p> : null}
    </main>
  );
}
