'use client';
/**
 * The arena in plan: every seat as a dot on the section's row arcs around a hairline rink. Seat positions come from
 * each section's `arc` (its share of the bowl), rows step outward from the boards.
 */
import { useMemo } from 'react';

export type MapSection = { id: string; name: string; zone: string; rows: number; seatsPerRow: number; arc: [number, number]; sold: number; free: number };
type Taken = [string, string, string, string][];

const W = 920;
const H = 620;
const CX = W / 2;
const CY = H / 2;

function seatXY(arc: [number, number], rows: number, perRow: number, r: number, s: number) {
  // Bowl as an ellipse around the rink; the home end (arc 0) is at the bottom.
  const t = arc[0] + ((s - 0.5) / perRow) * (arc[1] - arc[0]);
  const angle = Math.PI / 2 + t * 2 * Math.PI;
  // f runs from the boards (0) to the back row (1); rows of every section span the same depth.
  const f = (r - 1) / Math.max(rows, 1);
  const rx = 232 + f * 190;
  const ry = 132 + f * 150;
  return [CX + Math.cos(angle) * rx, CY + Math.sin(angle) * ry];
}

export function SeatMap({ sections, taken, onSection, highlight }: { sections: MapSection[]; taken: Taken; onSection?: (id: string) => void; highlight?: string }) {
  const takenSet = useMemo(() => new Map(taken.map(([s, r, n, st]) => [`${s}/${r}/${n}`, st])), [taken]);
  const dots = useMemo(() => {
    const out: { key: string; x: number; y: number; section: string; zone: string }[] = [];
    for (const sec of sections) {
      for (let r = 1; r <= sec.rows; r++) {
        for (let s = 1; s <= sec.seatsPerRow; s++) {
          const [x, y] = seatXY(sec.arc, sec.rows, sec.seatsPerRow, r, s);
          out.push({ key: `${sec.id}/${r}/${s}`, x, y, section: sec.id, zone: sec.zone });
        }
      }
    }
    return out;
  }, [sections]);

  return (
    <svg viewBox={`0 0 ${W} ${H}`} style={{ width: '100%', height: 'auto', display: 'block' }} role="img" aria-label="Seat map">
      {/* rink */}
      <g fill="none" stroke="var(--hair-2)" strokeWidth="1">
        <rect x={CX - 200} y={CY - 100} width={400} height={200} rx={70} />
        <line x1={CX} y1={CY - 100} x2={CX} y2={CY + 100} />
        <line x1={CX - 70} y1={CY - 100} x2={CX - 70} y2={CY + 100} />
        <line x1={CX + 70} y1={CY - 100} x2={CX + 70} y2={CY + 100} />
        <circle cx={CX} cy={CY} r={26} />
        <circle cx={CX - 135} cy={CY - 45} r={18} /><circle cx={CX - 135} cy={CY + 45} r={18} />
        <circle cx={CX + 135} cy={CY - 45} r={18} /><circle cx={CX + 135} cy={CY + 45} r={18} />
      </g>
      <text x={CX} y={CY + 82} textAnchor="middle" fontSize="10" fill="var(--ink-3)" className="mono">HOME END</text>
      <text x={CX} y={CY - 74} textAnchor="middle" fontSize="10" fill="var(--ink-3)" className="mono">AWAY END</text>
      {dots.map((d) => {
        const st = takenSet.get(d.key);
        const fill = st === 'sold' ? 'var(--accent)' : st === 'held' ? 'var(--pending)' : 'var(--hair-2)';
        const dim = highlight && highlight !== d.section ? 0.35 : 1;
        return <circle key={d.key} cx={d.x} cy={d.y} r={st ? 2.6 : 1.7} fill={fill} opacity={dim} onClick={() => onSection?.(d.section)} style={{ cursor: onSection ? 'pointer' : undefined }} />;
      })}
      {sections.map((s) => {
        const [x, y] = seatXY(s.arc, s.rows, s.seatsPerRow, s.rows + 1.4, s.seatsPerRow / 2 + 0.5);
        return (
          <text key={s.id} x={x} y={y} textAnchor="middle" fontSize="11" fill={s.zone === 'home' || s.zone === 'lounge18' ? 'var(--ink)' : 'var(--ink-3)'} className="mono" onClick={() => onSection?.(s.id)} style={{ cursor: 'pointer' }}>
            {s.id}
          </text>
        );
      })}
    </svg>
  );
}
