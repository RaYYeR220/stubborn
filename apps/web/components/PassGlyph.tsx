'use client';
/**
 * The pass glyph: five rings of short arcs whose pattern and rotation come from the hash of the current proof, so a
 * new proof looks different at a glance. It is not a code to scan: the proof itself travels to the gate.
 */
import { useMemo } from 'react';

function bytesOf(hex: string): number[] {
  const out: number[] = [];
  for (let i = 0; i + 1 < hex.length; i += 2) out.push(parseInt(hex.slice(i, i + 2), 16));
  return out.length ? out : [0];
}

export function PassGlyph({ seed, size = 240, color = 'var(--accent)' }: { seed: string; size?: number; color?: string }) {
  const arcs = useMemo(() => {
    const b = bytesOf(seed);
    const out: { r: number; a0: number; a1: number }[] = [];
    let k = 0;
    for (let ring = 0; ring < 5; ring++) {
      const r = 34 + ring * 18;
      const count = 18 + ring * 6;
      const rot = (b[(ring * 7) % b.length] / 255) * Math.PI * 2;
      for (let i = 0; i < count; i++) {
        const on = (b[k++ % b.length] >> (i % 8)) & 1;
        if (!on) continue;
        const a0 = rot + (i / count) * Math.PI * 2;
        out.push({ r, a0, a1: a0 + (Math.PI * 2) / count * 0.62 });
      }
    }
    return out;
  }, [seed]);
  const c = 140;
  return (
    <svg viewBox="0 0 280 280" width={size} height={size} aria-label="Gate pass">
      <circle cx={c} cy={c} r={128} fill="none" stroke="var(--hair-2)" />
      {arcs.map((a, i) => {
        const x0 = c + a.r * Math.cos(a.a0), y0 = c + a.r * Math.sin(a.a0);
        const x1 = c + a.r * Math.cos(a.a1), y1 = c + a.r * Math.sin(a.a1);
        return <path key={i} d={`M ${x0} ${y0} A ${a.r} ${a.r} 0 0 1 ${x1} ${y1}`} stroke={color} strokeWidth={3} strokeLinecap="round" fill="none" />;
      })}
      <circle cx={c} cy={c} r={5} fill={color} />
    </svg>
  );
}
