'use client';
import type { Step } from '@/lib/api';

export function Steps({ steps, pending }: { steps: Step[]; pending?: boolean }) {
  return (
    <ul className="steps">
      {steps.map((s, i) => (
        <li key={i}>
          <span className={`mark ${s.ok === true ? 'ok' : s.ok === false ? 'no' : ''}`}>{s.ok === true ? '✓' : s.ok === false ? '✕' : '·'}</span>
          <div>
            <div className="title">{s.title}</div>
            {s.detail ? <div className="detail">{s.detail}</div> : null}
            {s.link ? (
              <a href={s.link} target="_blank" rel="noreferrer">
                {s.link.includes('/transaction/') ? 'transaction ↗' : s.link.includes('/account/') ? 'account ↗' : 'open ↗'}
              </a>
            ) : null}
          </div>
        </li>
      ))}
      {pending ? (
        <li>
          <span className="mark blink">·</span>
          <div className="title muted">working on testnet…</div>
        </li>
      ) : null}
    </ul>
  );
}
