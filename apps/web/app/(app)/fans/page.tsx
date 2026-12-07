'use client';
import { useEffect, useState } from 'react';
import { ccd, explorerAccount, explorerTx, getJson, short, streamPost, type Step } from '@/lib/api';
import { Steps } from '@/components/Steps';

type Ticket = { eventId: string; seat: { section: string; row: string; seat: string }; status: string; ticketKey: string; paymentTx?: string; credentialTx: string };
type Persona = {
  slug: string; label: string; agentId: string; badge: string; wallet: string; card: string;
  mandate: { maxPerTicket: string; maxTickets: number; asset: string };
  fan: { fanId: string; adult: boolean; homeFan: boolean; credentialTx: string; enrolledAt: string } | null;
  tickets: Ticket[];
};

export default function Fans() {
  const [personas, setPersonas] = useState<Persona[]>([]);
  const [slug, setSlug] = useState('mikkel-agent');
  const [steps, setSteps] = useState<Step[]>([]);
  const [busy, setBusy] = useState(false);
  const load = () => getJson<Persona[]>('/api/personas').then(setPersonas).catch(() => undefined);
  useEffect(() => { load(); }, []);
  const p = personas.find((x) => x.slug === slug);

  const resell = async (t: Ticket) => {
    setBusy(true);
    setSteps([]);
    await streamPost(`/api/personas/${slug}/resell`, { ticketKey: t.ticketKey }, (ev, d: any) => {
      if (ev === 'step') setSteps((s) => [...s, d]);
      if (ev === 'done' && d?.ok === false) setSteps((s) => [...s, { at: '', kind: 'refusal', ok: false, title: 'Refused', detail: d.refused?.reason ?? d.error ?? d.outsideMandate }]);
    });
    setBusy(false);
    load();
  };

  return (
    <main className="page" data-surface="fan">
      <h1 className="h1">Fans</h1>
      <p className="lede">What each fan’s agent holds: a Verified Fan credential from one zero-knowledge proof (no name, date of birth or address ever left the fan’s wallet), the owner’s mandate, and tickets as revocable credentials.</p>
      <div style={{ display: 'flex', gap: 8, marginBottom: 20, flexWrap: 'wrap' }}>
        {personas.map((x) => <button key={x.slug} className={`btn ${slug === x.slug ? 'primary' : ''}`} onClick={() => setSlug(x.slug)}>{x.label}</button>)}
      </div>
      {p ? (
        <div className="grid cols-12">
          <section className="span-5 grid" style={{ alignContent: 'start' }}>
            <div className="panel">
              <h2 className="h2">Verified once</h2>
              {p.fan ? (
                <>
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    <span className={`chip ${p.fan.adult ? 'ok' : 'no'}`}>{p.fan.adult ? 'over 18 ✓' : 'over 18 ✕'}</span>
                    <span className={`chip ${p.fan.homeFan ? 'ok' : 'no'}`}>{p.fan.homeFan ? 'lives in Denmark ✓' : 'lives in Denmark ✕'}</span>
                  </div>
                  <p className="small" style={{ marginBottom: 0 }}>Revealed to the box office: <strong>nothing else</strong>. Fan id <span className="mono">{p.fan.fanId}</span> is random.</p>
                  <p className="small"><a href={explorerTx(p.fan.credentialTx)} target="_blank" rel="noreferrer">Verified Fan credential ↗</a></p>
                </>
              ) : <p className="small muted">Not enrolled yet.</p>}
            </div>
            <div className="panel">
              <h2 className="h2">Mandate</h2>
              <p style={{ fontSize: 18, lineHeight: 1.5, margin: 0 }}>
                Up to <span className="chip">{p.mandate.maxTickets} tickets</span> per match, at most <span className="chip">{ccd(p.mandate.maxPerTicket)}</span> each. Resell only at <span className="chip">face value</span>.
              </p>
              <p className="small muted">Enforced by the agent before it signs, and again by the box office.</p>
            </div>
            <div className="panel small">
              <div>Agent <span className="mono">#{p.agentId}</span> · badge <span className="mono">{p.badge}</span></div>
              <div style={{ marginTop: 6 }}>Pays from its own wallet <a href={explorerAccount(p.wallet)} target="_blank" rel="noreferrer" className="mono">{short(p.wallet, 6)} ↗</a></div>
              <div style={{ marginTop: 6 }}><a href={p.card} target="_blank" rel="noreferrer">Agent Card ↗</a></div>
            </div>
          </section>
          <section className="span-7 grid" style={{ alignContent: 'start' }}>
            <div className="panel">
              <h2 className="h2">Tickets</h2>
              {p.tickets.length === 0 ? <p className="small muted">None yet. Buy some on the Try it page.</p> : null}
              <table className="t">
                <thead><tr><th>Seat</th><th>Status</th><th>On chain</th><th /></tr></thead>
                <tbody>
                  {p.tickets.map((t) => (
                    <tr key={t.ticketKey}>
                      <td className="mono">{t.seat.section} · {t.seat.row}/{t.seat.seat}</td>
                      <td>{t.status === 'active' ? <span className="chip ok">active</span> : t.status === 'listed' ? <span className="chip">listed at face</span> : <span className="chip" style={{ textDecoration: 'line-through' }}>{t.status}</span>}</td>
                      <td className="small">{t.paymentTx ? <a href={explorerTx(t.paymentTx)} target="_blank" rel="noreferrer">payment ↗</a> : null} <a href={explorerTx(t.credentialTx)} target="_blank" rel="noreferrer">ticket ↗</a></td>
                      <td>{t.status === 'active' ? <button className="btn" disabled={busy} onClick={() => resell(t)}>Resell at face</button> : null}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {steps.length ? <div className="panel"><Steps steps={steps} pending={busy} /></div> : null}
          </section>
        </div>
      ) : <p className="muted">Loading…</p>}
    </main>
  );
}
