'use client';
import { useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { API, TAGS, ccd, explorerTx, getJson, streamPost, type Check, type Step } from '@/lib/api';
import { Steps } from '@/components/Steps';

type Persona = {
  slug: string; label: string; agentId: string; badge: string; wallet: string; owner: { adult: boolean; homeCountry: string };
  fan: { adult: boolean; homeFan: boolean; revokedAt: string | null } | null; tickets: { eventId: string; seat: { section: string; row: string; seat: string }; status: string }[];
};
type Section = { id: string; name: string; zone: string; faceValue: string; free: number };
type EventView = { id: string; title: string; venue: string; startsAt: string; sections: Section[] };
type Attack = { id: string; title: string; story: string };
type AttackResult = { id: string; title: string; refused: boolean; by: string; code?: string; detail?: string; receipt?: string; baseline: { lets_through: boolean; why: string }; ms: number };
type Outcome =
  | { kind: 'ok'; title: string; lines: { text: string; link?: string }[] }
  | { kind: 'refused'; code?: string; detail?: string; receipt?: string; by?: string; baseline?: AttackResult['baseline'] }
  | { kind: 'error'; message: string };

const RULE: Record<string, string> = { home: 'home-country residents', lounge18: '18+ only', away: 'any verified fan', side: 'any verified fan', family: 'any verified fan' };

export default function Demo() {
  const [personas, setPersonas] = useState<Persona[]>([]);
  const [events, setEvents] = useState<EventView[]>([]);
  const [attacks, setAttacks] = useState<Attack[]>([]);
  const [board, setBoard] = useState<{ attacks: AttackResult[]; stubborn: { refused: number; of: number }; badgeOnly: { letThrough: number; of: number } } | null>(null);
  const [slug, setSlug] = useState('mikkel-agent');
  const [eventId, setEventId] = useState('');
  const [section, setSection] = useState('H1');
  const [quantity, setQuantity] = useState(1);
  const [message, setMessage] = useState('');
  const [steps, setSteps] = useState<Step[]>([]);
  const [running, setRunning] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const abort = useRef<AbortController | null>(null);

  const refresh = () => {
    getJson<Persona[]>('/api/personas').then(setPersonas).catch(() => undefined);
    getJson<typeof board>('/api/scoreboard').then(setBoard).catch(() => undefined);
  };
  useEffect(() => {
    refresh();
    getJson<{ events: EventView[] }>('/api/events').then((r) => { setEvents(r.events); setEventId(r.events[0]?.id ?? ''); }).catch(() => undefined);
    getJson<{ attacks: Attack[] }>('/api/attacks').then((r) => setAttacks(r.attacks)).catch(() => undefined);
  }, []);

  const event = events.find((e) => e.id === eventId);
  const persona = personas.find((p) => p.slug === slug);
  const sec = event?.sections.find((s) => s.id === section);

  const go = async (label: string, path: string, body: unknown, onDone: (data: any) => Outcome) => {
    abort.current?.abort();
    const ac = new AbortController();
    abort.current = ac;
    setSteps([]);
    setOutcome(null);
    setRunning(label);
    try {
      await streamPost(path, body, (ev, data: any) => {
        if (ev === 'step') setSteps((s) => [...s, data as Step]);
        if (ev === 'done') setOutcome(onDone(data));
        if (ev === 'failed') {
          const r = data?.refusal as Check | undefined;
          setOutcome(r ? { kind: 'refused', code: r.code, detail: r.detail, receipt: data.receipt, by: 'box office' } : { kind: 'error', message: data?.message ?? 'failed' });
        }
      }, ac.signal);
    } catch (e) {
      if ((e as Error).name !== 'AbortError') setOutcome({ kind: 'error', message: (e as Error).message });
    } finally {
      setRunning(null);
      refresh();
    }
  };

  const buy = () =>
    go(`${persona?.label ?? slug}: buy`, `/api/personas/${slug}/buy`, { eventId, section, quantity }, (d) => ({
      kind: 'ok',
      title: `${d.tickets?.length ?? 0} ticket(s) issued to agent #${persona?.agentId}`,
      lines: [
        { text: `paid ${ccd(d.payment?.amount ?? 0)} over x402, fee sponsored`, link: d.payment?.tx ? explorerTx(d.payment.tx) : undefined },
        ...(d.tickets ?? []).map((t: any) => ({ text: `ticket ${t.seat.section} · row ${t.seat.row} · seat ${t.seat.seat}`, link: explorerTx(t.credential.txHash) })),
        { text: 'signed receipt', link: `/receipts/${d.receipt}` },
      ],
    }));

  const revoke = () =>
    go(`${persona?.label ?? slug}: owner pulls Verified Fan`, `/api/personas/${slug}/revoke`, {}, (d) => ({
      kind: 'ok', title: 'Revoked on chain. The next purchase will be refused.', lines: [{ text: 'revocation', link: d.txHash ? explorerTx(d.txHash) : undefined }],
    }));

  const enroll = () =>
    go(`${persona?.label ?? slug}: owner verifies again`, `/api/personas/${slug}/enroll`, {}, (d) => ({
      kind: 'ok', title: `New Verified Fan credential issued (adult ${d.adult ? '✓' : '✕'}, lives in Denmark ${d.homeFan ? '✓' : '✕'})`,
      lines: [{ text: 'credential', link: d.credential?.txHash ? explorerTx(d.credential.txHash) : undefined }, { text: 'enrolment receipt', link: `/receipts/${d.receipt}` }],
    }));

  const chat = () =>
    go(`${persona?.label ?? slug}: chat`, `/api/personas/${slug}/chat`, { message }, (d) => ({ kind: 'ok', title: 'Agent replied', lines: [{ text: d.reply }] }));

  const attack = (a: Attack) =>
    go(a.title, `/api/attacks/${a.id}`, {}, (d: AttackResult) =>
      d.refused ? { kind: 'refused', code: d.code, detail: d.detail, receipt: d.receipt, by: d.by, baseline: d.baseline } : { kind: 'error', message: d.detail ?? 'the attempt went through' },
    );

  const rows = useMemo(() => attacks.map((a) => ({ a, r: board?.attacks.find((x) => x.id === a.id) })), [attacks, board]);

  return (
    <main className="page" data-surface="judge">
      <h1 className="h1">Run it yourself</h1>
      <p className="lede">
        Every button runs for real on Concordium testnet: a fan’s agent checks the box office, proves Verified Fan status for that exact payment, pays over x402 with the
        fee sponsored, and receives its tickets as revocable credentials. Or try to cheat it, and watch the box office refuse before any money moves.
      </p>
      <div className="grid cols-12">
        <section className="span-5 grid" style={{ alignContent: 'start' }}>
          <div className="panel">
            <h2 className="h2">Send a fan’s agent</h2>
            <div className="grid" style={{ gridTemplateColumns: '1fr', gap: 10 }}>
              {personas.map((p) => (
                <label key={p.slug} className="panel" style={{ padding: 12, cursor: 'pointer', background: slug === p.slug ? 'var(--card)' : 'transparent', borderColor: slug === p.slug ? 'var(--ink-3)' : 'var(--hair)' }}>
                  <input type="radio" name="p" checked={slug === p.slug} onChange={() => setSlug(p.slug)} style={{ display: 'none' }} />
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                    <strong style={{ fontWeight: 500 }}>{p.label}</strong>
                    <span className="mono small muted">agent #{p.agentId}</span>
                  </div>
                  <div style={{ display: 'flex', gap: 6, marginTop: 8, flexWrap: 'wrap' }}>
                    <span className={`chip ${p.fan?.adult ? 'ok' : 'no'}`}>{p.fan?.adult ? 'proved 18+' : 'not 18+'}</span>
                    <span className={`chip ${p.fan?.homeFan ? 'ok' : 'no'}`}>{p.fan?.homeFan ? 'proved: lives in Denmark' : 'not a Denmark resident'}</span>
                    <span className="chip">{p.tickets.filter((t) => t.status === 'active').length} active ticket(s)</span>
                    {p.fan?.revokedAt ? <span className="chip no">Verified Fan pulled by owner</span> : null}
                  </div>
                </label>
              ))}
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 80px', gap: 8, marginTop: 14 }}>
              <select value={eventId} onChange={(e) => setEventId(e.target.value)} className="btn" style={{ borderRadius: 2 }}>
                {events.map((e) => <option key={e.id} value={e.id}>{e.title}</option>)}
              </select>
              <select value={section} onChange={(e) => setSection(e.target.value)} className="btn" style={{ borderRadius: 2 }}>
                {event?.sections.map((s) => <option key={s.id} value={s.id}>{s.id} · {s.name} · {ccd(s.faceValue)}</option>)}
              </select>
              <input type="number" min={1} max={4} value={quantity} onChange={(e) => setQuantity(Number(e.target.value))} className="btn" style={{ borderRadius: 2, width: "100%", minWidth: 0 }} />
            </div>
            {sec ? <p className="small muted" style={{ margin: '8px 2px 0' }}>{sec.name}: {RULE[sec.zone]} · {sec.free} seats left</p> : null}
            <div style={{ display: 'flex', gap: 8, marginTop: 14, flexWrap: 'wrap' }}>
              <button className="btn primary" disabled={!!running || !eventId} onClick={buy}>Buy {quantity} at face value</button>
              {persona?.fan && !persona.fan.revokedAt ? (
                <button className="btn danger" disabled={!!running} onClick={revoke} title="The owner's kill switch: revoke the agent's Verified Fan credential on chain">Owner pulls Verified Fan</button>
              ) : (
                <button className="btn" disabled={!!running} onClick={enroll} title="The owner proves again from their identity; a new credential is issued">Owner verifies again</button>
              )}
            </div>
            <div style={{ display: 'flex', gap: 8, marginTop: 14 }}>
              <input value={message} onChange={(e) => setMessage(e.target.value)} placeholder="Or ask the agent: “two seats behind the home goal for Sweden”" className="btn" style={{ flex: 1, borderRadius: 2 }} />
              <button className="btn" disabled={!!running || !message.trim()} onClick={chat}>Ask</button>
            </div>
          </div>

          <div className="panel">
            <h2 className="h2">Try to cheat it</h2>
            <p className="small muted" style={{ marginTop: -6 }}>Each one runs against the live box office. Nothing is faked.</p>
            <div className="grid" style={{ gridTemplateColumns: '1fr 1fr', gap: 8 }}>
              {attacks.map((a) => (
                <button key={a.id} className="btn danger" style={{ borderRadius: 2, textAlign: 'left', padding: '10px 12px' }} disabled={!!running} onClick={() => attack(a)} title={a.story}>
                  {a.title}
                </button>
              ))}
            </div>
          </div>
        </section>

        <section className="span-7 grid" style={{ alignContent: 'start' }}>
          <div className="panel" style={{ minHeight: 320 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
              <h2 className="h2">{running ?? 'Live'}</h2>
              <span className="small muted mono">{API.replace('https://', '')}</span>
            </div>
            {steps.length === 0 && !running && !outcome ? <p className="muted small">Pick an agent and press a button. Each step appears here as it happens on chain.</p> : null}
            <Steps steps={steps} pending={!!running} />
            {outcome ? <OutcomeCard o={outcome} /> : null}
          </div>

          <div className="panel">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', flexWrap: 'wrap', gap: 8 }}>
              <h2 className="h2">Twelve attacks, two gates</h2>
              {board && board.stubborn.of > 0 ? (
                <span className="small">
                  Stubborn refused <strong>{board.stubborn.refused} of {board.stubborn.of}</strong> · a badge check alone lets <strong style={{ color: 'var(--refuse)' }}>{board.badgeOnly.letThrough}</strong> through
                </span>
              ) : null}
            </div>
            <table className="t">
              <thead>
                <tr><th>Attack</th><th>Stubborn</th><th>Badge check only</th></tr>
              </thead>
              <tbody>
                {rows.map(({ a, r }) => (
                  <tr key={a.id}>
                    <td>{a.title}<div className="small muted">{a.story}</div></td>
                    <td>{r ? (r.refused ? <><span className="tag">{TAGS[r.code ?? ''] ?? r.code}</span> <span className="small muted">by the {r.by}</span>{r.receipt ? <> · <Link className="small" href={`/receipts/${r.receipt}`}>receipt</Link></> : null}</> : <span className="tag ok">let through</span>) : <span className="muted small">not run yet</span>}</td>
                    <td className="small">{r ? (r.baseline.lets_through ? <span style={{ color: 'var(--refuse)' }}>lets it through</span> : <span>refuses</span>) : '—'}<div className="muted">{r?.baseline.why}</div></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      </div>
    </main>
  );
}

function OutcomeCard({ o }: { o: Outcome }) {
  if (o.kind === 'ok') {
    return (
      <div className="panel" style={{ marginTop: 14, background: 'var(--card)' }}>
        <div className="title" style={{ fontWeight: 500 }}>{o.title}</div>
        {o.lines.map((l, i) => (
          <div key={i} className="small" style={{ marginTop: 6, whiteSpace: 'pre-wrap' }}>
            {l.link ? <a href={l.link} target={l.link.startsWith('http') ? '_blank' : undefined} rel="noreferrer">{l.text} ↗</a> : l.text}
          </div>
        ))}
      </div>
    );
  }
  if (o.kind === 'refused') {
    return (
      <div className="panel" style={{ marginTop: 14, background: 'var(--refuse-soft)', borderColor: 'color-mix(in srgb, var(--refuse) 30%, transparent)' }}>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <span className="tag">{TAGS[o.code ?? ''] ?? o.code ?? 'REFUSED'}</span>
          <strong style={{ fontWeight: 500 }}>Refused by the {o.by ?? 'box office'}, before any money moved</strong>
        </div>
        <div className="small" style={{ marginTop: 8 }}>{o.detail}</div>
        {o.baseline ? <div className="small muted" style={{ marginTop: 6 }}>A badge check alone: {o.baseline.lets_through ? 'would have let it through' : 'refuses it too'} ({o.baseline.why}).</div> : null}
        {o.receipt ? <div className="small" style={{ marginTop: 6 }}><Link href={`/receipts/${o.receipt}`}>signed refusal receipt ↗</Link></div> : null}
      </div>
    );
  }
  return <div className="panel small" style={{ marginTop: 14 }}>{o.message}</div>;
}
