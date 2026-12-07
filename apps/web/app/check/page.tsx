'use client';
import { useState } from 'react';
import { getJson } from '@/lib/api';

type Facts = { tokenId: string | null; active: boolean; ownerAccount: string | null; ownerIdentity: { providerName: string; business: boolean; validTo?: string } | null; wallet: string | null; evidence: { check: string; ok: boolean; detail: string }[] };

export default function Check() {
  const [id, setId] = useState('1953');
  const [facts, setFacts] = useState<Facts | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      setFacts(await getJson<Facts>(`/api/agents/${encodeURIComponent(id.trim())}/check`));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <main className="page" style={{ maxWidth: 980 }}>
      <h1 className="h1">Check any agent</h1>
      <p className="lede">The checks the box office runs before it deals with an agent, on any agent in the Concordium testnet Agent Registry: the seven custody checks Concordium recommends, plus the identity provider behind the owner, business or person, and the CIS-8 key binding read again from chain.</p>
      <div style={{ display: 'flex', gap: 8 }}>
        <input className="btn" style={{ borderRadius: 10, width: 260 }} value={id} onChange={(e) => setId(e.target.value)} placeholder="token id or badge" />
        <button className="btn primary" disabled={busy} onClick={run}>{busy ? 'Reading the chain…' : 'Check'}</button>
      </div>
      {error ? <p className="small" style={{ color: 'var(--refuse)' }}>{error}</p> : null}
      {facts ? (
        <div className="panel" style={{ marginTop: 20 }}>
          <p className="small" style={{ marginTop: 0 }}>
            {facts.tokenId ? <>Agent #{facts.tokenId} · {facts.active ? 'Active' : 'not active'} · owner {facts.ownerIdentity ? `${facts.ownerIdentity.business ? 'business' : 'person'} verified by ${facts.ownerIdentity.providerName}` : 'unknown'}</> : 'Not in the Agent Registry.'}
          </p>
          <ul className="steps">
            {facts.evidence.map((c) => (
              <li key={c.check}>
                <span className={`mark ${c.ok ? 'ok' : 'no'}`}>{c.ok ? '✓' : '✕'}</span>
                <div><div className="title">{c.check}</div><div className="detail">{c.detail}</div></div>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </main>
  );
}
