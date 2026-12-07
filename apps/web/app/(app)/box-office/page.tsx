'use client';
import { useEffect, useState } from 'react';
import Link from 'next/link';
import { TAGS, ccd, explorerTx, getJson, short } from '@/lib/api';
import { SeatMap, type MapSection } from '@/components/SeatMap';

type EventView = { id: string; title: string; venue: string; startsAt: string; sections: (MapSection & { faceValue: string })[] };
type Receipt = {
  seq: number; hash: string; kind: string; eventId: string; at: string; seat?: { section: string; row: string; seat: string };
  agent: { tokenId: string | null }; payment?: { tx: string; amount: string }; credential?: { tx?: string }; checks: { code: string; ok: boolean; detail: string }[];
};
type Stats = { sold: number; active: number; resales: number; entries: number; fans: number; refusals: number; refusalsByCheck: Record<string, number>; receipts: number; anchors: number };
type Anchor = { id: number; first_seq: number; last_seq: number; root: string; tx: string | null; created_at: string; explorer: string | null };

export default function BoxOffice() {
  const [event, setEvent] = useState<EventView | null>(null);
  const [taken, setTaken] = useState<[string, string, string, string][]>([]);
  const [receipts, setReceipts] = useState<Receipt[]>([]);
  const [stats, setStats] = useState<Stats | null>(null);
  const [anchors, setAnchors] = useState<Anchor[]>([]);
  const [tab, setTab] = useState<'feed' | 'anchors'>('feed');
  const [focus, setFocus] = useState<string | undefined>();

  useEffect(() => {
    let live = true;
    const load = async () => {
      try {
        const { events } = await getJson<{ events: EventView[] }>('/api/events');
        const e = events[0];
        const [seats, rs, st, an] = await Promise.all([
          getJson<{ taken: [string, string, string, string][] }>(`/api/events/${e.id}/seats`),
          getJson<{ receipts: Receipt[] }>('/api/receipts?limit=60'),
          getJson<Stats>('/api/stats'),
          getJson<{ anchors: Anchor[] }>('/api/anchors'),
        ]);
        if (!live) return;
        setEvent(e); setTaken(seats.taken); setReceipts(rs.receipts); setStats(st); setAnchors(an.anchors);
      } catch {
        // keep the last good state
      }
    };
    load();
    const t = setInterval(load, 4000);
    return () => { live = false; clearInterval(t); };
  }, []);

  const capacity = event?.sections.reduce((s, x) => s + x.rows * x.seatsPerRow, 0) ?? 0;
  const focused = event?.sections.find((s) => s.id === focus);
  const refusals = Object.entries(stats?.refusalsByCheck ?? {}).sort((a, b) => b[1] - a[1]);

  return (
    <main className="page" data-surface="boxoffice">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'end', gap: 16, flexWrap: 'wrap' }}>
        <div>
          <h1 className="h1">{event ? `${event.title}` : 'Box office'}</h1>
          <p className="lede" style={{ marginBottom: 12 }}>{event ? `${event.venue} · ${new Date(event.startsAt).toUTCString().slice(0, 22)} UTC` : '…'}</p>
        </div>
        <div style={{ display: 'flex', gap: 22 }} className="mono small">
          <span><strong>{stats?.sold ?? '–'}</strong> / {capacity} sold</span>
          <span><strong>{stats?.resales ?? '–'}</strong> resold at face</span>
          <span><strong>{stats?.entries ?? '–'}</strong> admitted</span>
          <span style={{ color: 'var(--refuse)' }}><strong>{stats?.refusals ?? '–'}</strong> refused</span>
          <span><strong>{stats?.anchors ?? '–'}</strong> anchors on chain</span>
        </div>
      </div>

      <div className="grid cols-12">
        <section className="span-8 panel">
          <SeatMap sections={event?.sections ?? []} taken={taken} onSection={(id) => setFocus(id === focus ? undefined : id)} highlight={focus} />
          {focused ? (
            <p className="small" style={{ margin: '8px 4px 0' }}>
              <strong>{focused.id} · {focused.name}</strong> · {focused.zone === 'home' ? 'home-country residents only' : focused.zone === 'lounge18' ? '18+ only' : 'any verified fan'} · face value {ccd(focused.faceValue)} · {focused.sold} sold · {focused.free} free
            </p>
          ) : <p className="small muted" style={{ margin: '8px 4px 0' }}>Every dot is a seat. Click a section for its rule.</p>}
        </section>

        <section className="span-4 grid" style={{ alignContent: 'start' }}>
          <div className="panel">
            <h2 className="h2">Refused, by reason</h2>
            {refusals.length === 0 ? <p className="small muted">No refusals yet.</p> : null}
            <div className="grid" style={{ gridTemplateColumns: '1fr 1fr', gap: 8 }}>
              {refusals.map(([code, n]) => (
                <div key={code} className="panel" style={{ padding: 10, background: 'var(--card)' }}>
                  <div className="mono" style={{ fontSize: 22 }}>{n}</div>
                  <span className="tag">{TAGS[code] ?? code}</span>
                </div>
              ))}
            </div>
          </div>

          <div className="panel">
            <div style={{ display: 'flex', gap: 8, marginBottom: 10 }}>
              <button className={`btn ${tab === 'feed' ? 'primary' : ''}`} onClick={() => setTab('feed')}>Live record</button>
              <button className={`btn ${tab === 'anchors' ? 'primary' : ''}`} onClick={() => setTab('anchors')}>Anchors</button>
            </div>
            {tab === 'feed' ? (
              <ul className="steps">
                {receipts.map((r) => {
                  const bad = r.checks.find((c) => !c.ok);
                  return (
                    <li key={r.seq}>
                      <span className={`mark ${r.kind === 'refusal' ? 'no' : 'ok'}`}>{r.kind === 'refusal' ? '✕' : '✓'}</span>
                      <div>
                        <div className="title">
                          {r.kind === 'refusal' ? <span className="tag">{TAGS[bad?.code ?? ''] ?? 'REFUSED'}</span> : <span className="tag ok">{r.kind.toUpperCase()}</span>}{' '}
                          <span className="mono small">agent #{r.agent.tokenId ?? '?'}</span> {r.seat ? <span className="small muted">· {r.seat.section} {r.seat.row}/{r.seat.seat}</span> : null}
                        </div>
                        <div className="detail">{r.kind === 'refusal' ? bad?.detail : r.payment ? `${ccd(r.payment.amount)} · ` : ''}{new Date(r.at).toLocaleTimeString()}</div>
                        <div className="small">
                          {r.payment ? <a href={explorerTx(r.payment.tx)} target="_blank" rel="noreferrer">tx ↗</a> : null} <Link href={`/receipts/${r.hash}`}>receipt ↗</Link>
                        </div>
                      </div>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <table className="t">
                <thead><tr><th>Batch</th><th>Root</th><th>On chain</th></tr></thead>
                <tbody>
                  {anchors.map((a) => (
                    <tr key={a.id}>
                      <td className="mono">#{a.first_seq}–{a.last_seq}</td>
                      <td className="mono small">{short(a.root, 6)}</td>
                      <td>{a.explorer ? <a href={a.explorer} target="_blank" rel="noreferrer">anchored ↗</a> : <span className="blink muted">pending</span>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </section>
      </div>
    </main>
  );
}
