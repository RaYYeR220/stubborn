'use client';
import { useEffect, useState } from 'react';
import Link from 'next/link';
import { TAGS, getJson } from '@/lib/api';
import { PassGlyph } from '@/components/PassGlyph';
import { sha256 } from '@/lib/verify';

type Persona = { slug: string; label: string; agentId: string; tickets: { eventId: string; seat: { section: string; row: string; seat: string }; status: string; ticketKey: string }[] };
type Verdict = { ok: boolean; seat?: { section: string; row: string; seat: string }; reason?: string; detail?: string; receipt?: string };

export default function Gate() {
  const [personas, setPersonas] = useState<Persona[]>([]);
  const [pick, setPick] = useState<string>('');
  const [pass, setPass] = useState<{ eventId: string; gateId: string; window: number; presentation: string; seed: string } | null>(null);
  const [verdict, setVerdict] = useState<Verdict | null>(null);
  const [busy, setBusy] = useState(false);
  const gateId = 'G1';

  useEffect(() => {
    getJson<Persona[]>('/api/personas').then((p) => {
      setPersonas(p);
      const first = p.flatMap((x) => x.tickets.filter((t) => t.status === 'active').map((t) => `${x.slug}|${t.ticketKey}`))[0];
      if (first) setPick(first);
    }).catch(() => undefined);
  }, []);

  // The fan's phone: a fresh pass every window.
  useEffect(() => {
    if (!pick) return;
    let live = true;
    const [slug, key] = pick.split('|');
    const load = async () => {
      try {
        const p = await getJson<{ eventId: string; gateId: string; window: number; presentation: string }>(`/api/personas/${slug}/pass?ticketKey=${key}&gateId=${gateId}`);
        const seed = await sha256(p.presentation);
        if (!live) return;
        setPass({ ...p, seed });
      } catch {
        // keep the last pass
      }
    };
    load();
    const t = setInterval(load, 15_000);
    return () => { live = false; clearInterval(t); };
  }, [pick]);

  const screenshot = async () => {
    const [slug, key] = pick.split('|');
    const p = await getJson<{ eventId: string; gateId: string; window: number; presentation: string }>(`/api/personas/${slug}/pass?ticketKey=${key}&gateId=${gateId}&ago=60`);
    await scan({ ...p, seed: '' });
  };

  const scan = async (p: typeof pass) => {
    if (!p) return;
    setBusy(true);
    setVerdict(null);
    try {
      const res = await fetch(`${process.env.NEXT_PUBLIC_API_URL ?? 'https://34-88-95-218.sslip.io'}/api/gate/${gateId}/scan`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ eventId: p.eventId, presentation: p.presentation }),
      });
      setVerdict(await res.json());
    } finally {
      setBusy(false);
    }
  };

  const options = personas.flatMap((x) => x.tickets.map((t) => ({ value: `${x.slug}|${t.ticketKey}`, label: `${x.label} · ${t.seat.section} ${t.seat.row}/${t.seat.seat} · ${t.status}` })));

  return (
    <main className="page" data-surface="gate" style={{ maxWidth: 1100 }}>
      <h1 className="h1">Gate</h1>
      <p className="lede">The fan’s phone shows a pass that changes every 15 seconds: a fresh zero-knowledge proof of the ticket for this gate and this moment. The steward learns the seat and nothing about the person. A screenshot goes stale; a resold ticket is revoked; a ticket works once.</p>
      <select className="btn" style={{ borderRadius: 10, marginBottom: 20 }} value={pick} onChange={(e) => { setPass(null); setVerdict(null); setPick(e.target.value); }}>
        {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
      <div className="grid cols-12">
        <section className="span-5 panel" style={{ display: 'grid', placeItems: 'center', padding: 28 }}>
          <div className="small muted mono">fan’s phone · gate {gateId}</div>
          {pass ? <PassGlyph seed={pass.seed} /> : <div style={{ height: 240 }} className="muted small">making a pass…</div>}
          <div className="small" style={{ textAlign: 'center' }}>Proves: a valid ticket for this match<br />Reveals: the seat, nothing else</div>
          <div style={{ display: 'flex', gap: 8, marginTop: 16 }}>
            <button className="btn primary" disabled={!pass || busy} onClick={() => scan(pass)}>Show at gate</button>
            <button className="btn danger" disabled={!pass || busy} onClick={screenshot} title="A pass made a minute ago, as a forwarded screenshot would be">Try a screenshot from a minute ago</button>
          </div>
        </section>
        <section className="span-7 panel" style={{ display: 'grid', placeItems: 'center', minHeight: 420 }}>
          <div style={{ width: 300, height: 300, borderRadius: '50%', display: 'grid', placeItems: 'center', textAlign: 'center', border: '1px solid var(--hair-2)', background: verdict ? (verdict.ok ? 'var(--admit)' : 'var(--refuse)') : 'var(--card)', color: verdict ? '#fff' : 'var(--ink-3)', transition: 'background .15s' }}>
            {busy ? <span className="blink">verifying…</span> : verdict ? (
              verdict.ok ? (
                <div><div style={{ fontSize: 14, letterSpacing: '.1em' }}>ADMIT</div><div style={{ fontSize: 44, fontWeight: 500 }} className="mono">{verdict.seat?.section} · {verdict.seat?.row}/{verdict.seat?.seat}</div><div className="small">data received: seat only</div></div>
              ) : (
                <div style={{ padding: 24 }}><div style={{ fontSize: 14, letterSpacing: '.1em' }}>REFUSED</div><div className="mono" style={{ fontSize: 22, margin: '6px 0' }}>{TAGS[verdict.reason ?? ''] ?? verdict.reason}</div><div className="small">{verdict.detail}</div></div>
              )
            ) : <span>waiting for a pass</span>}
          </div>
          {verdict?.receipt ? <Link className="small" href={`/receipts/${verdict.receipt}`} style={{ marginTop: 14 }}>entry receipt ↗</Link> : null}
        </section>
      </div>
    </main>
  );
}
