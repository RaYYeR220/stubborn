/**
 * The arena and its fixtures. The venue and the fixtures are fictional demo data; the seat layout follows a
 * typical ice-hockey bowl: two ends behind the goals, six sides along the boards, a family block and an 18+ lounge.
 */

export type Zone = 'home' | 'away' | 'side' | 'family' | 'lounge18';

export interface Section {
  id: string;
  name: string;
  zone: Zone;
  rows: number;
  seatsPerRow: number;
  /** Face value in minor units of the event's settlement asset. */
  faceValue: bigint;
  tier: 'standard' | 'centre' | 'lounge';
  /** Position on the bowl, 0..1 clockwise from the home end centre (drives the seat-map drawing). */
  arc: [number, number];
}

export interface Asset {
  /** `CCD` or a protocol-level token id such as `EURR`. */
  id: string;
  decimals: number;
  symbol: string;
}

export interface EventInfo {
  id: string;
  title: string;
  home: string;
  away: string;
  venue: string;
  startsAt: string;
  /** When the presale for Verified Fans closes and general sale opens. */
  presaleUntil: string;
  asset: Asset;
  sections: Section[];
  /** Most tickets one verified fan may hold for this event, resale purchases included. */
  perFanCap: number;
}

export const CCD: Asset = { id: 'CCD', decimals: 6, symbol: 'CCD' };

/** Minor units from a decimal string in the asset's decimals ("24.5" CCD → 24_500_000n). */
export function toMinor(amount: string, asset: Asset): bigint {
  const [whole, frac = ''] = amount.split('.');
  if (!/^\d+$/.test(whole) || !/^\d*$/.test(frac) || frac.length > asset.decimals) {
    throw new Error(`not an amount in ${asset.symbol}: ${amount}`);
  }
  return BigInt(whole) * 10n ** BigInt(asset.decimals) + BigInt(frac.padEnd(asset.decimals, '0') || '0');
}

export function formatMinor(minor: bigint, asset: Asset): string {
  const base = 10n ** BigInt(asset.decimals);
  const whole = minor / base;
  const frac = (minor % base).toString().padStart(asset.decimals, '0').replace(/0+$/, '');
  return `${whole}${frac ? `.${frac}` : ''} ${asset.symbol}`;
}

function sections(asset: Asset): Section[] {
  const p = (v: string) => toMinor(v, asset);
  return [
    { id: 'H1', name: 'Home end · left', zone: 'home', rows: 12, seatsPerRow: 24, faceValue: p('24.5'), tier: 'standard', arc: [0.94, 1.0] },
    { id: 'H2', name: 'Home end · right', zone: 'home', rows: 12, seatsPerRow: 24, faceValue: p('24.5'), tier: 'standard', arc: [0.0, 0.06] },
    { id: 'S1', name: 'East side · corner', zone: 'side', rows: 14, seatsPerRow: 22, faceValue: p('39.5'), tier: 'standard', arc: [0.07, 0.16] },
    { id: 'S2', name: 'East side · centre', zone: 'side', rows: 14, seatsPerRow: 26, faceValue: p('49.5'), tier: 'centre', arc: [0.17, 0.33] },
    { id: 'S3', name: 'East side · corner', zone: 'side', rows: 14, seatsPerRow: 22, faceValue: p('39.5'), tier: 'standard', arc: [0.34, 0.43] },
    { id: 'A1', name: 'Away end · left', zone: 'away', rows: 12, seatsPerRow: 24, faceValue: p('24.5'), tier: 'standard', arc: [0.44, 0.5] },
    { id: 'A2', name: 'Away end · right', zone: 'away', rows: 12, seatsPerRow: 24, faceValue: p('24.5'), tier: 'standard', arc: [0.5, 0.56] },
    { id: 'S4', name: 'West side · corner', zone: 'side', rows: 14, seatsPerRow: 22, faceValue: p('39.5'), tier: 'standard', arc: [0.57, 0.66] },
    { id: 'S5', name: 'West side · centre', zone: 'side', rows: 14, seatsPerRow: 26, faceValue: p('49.5'), tier: 'centre', arc: [0.67, 0.75] },
    { id: 'L1', name: 'Blue Line Lounge (18+)', zone: 'lounge18', rows: 4, seatsPerRow: 20, faceValue: p('59.5'), tier: 'lounge', arc: [0.76, 0.8] },
    { id: 'F1', name: 'Family block', zone: 'family', rows: 10, seatsPerRow: 22, faceValue: p('19.5'), tier: 'standard', arc: [0.81, 0.86] },
    { id: 'S6', name: 'West side · corner', zone: 'side', rows: 14, seatsPerRow: 22, faceValue: p('39.5'), tier: 'standard', arc: [0.87, 0.93] },
  ];
}

export function demoEvents(asset: Asset = CCD, now = new Date()): EventInfo[] {
  const day = 24 * 3600 * 1000;
  const at = (days: number, hour: number) => {
    const d = new Date(now.getTime() + days * day);
    d.setUTCHours(hour, 0, 0, 0);
    return d.toISOString();
  };
  return [
    {
      id: 'DEN-SWE-0412',
      title: 'Denmark v Sweden',
      home: 'Denmark',
      away: 'Sweden',
      venue: 'Nordlys Arena',
      startsAt: at(9, 18),
      presaleUntil: at(2, 9),
      asset,
      sections: sections(asset),
      perFanCap: 4,
    },
    {
      id: 'DEN-NOR-0419',
      title: 'Denmark v Norway',
      home: 'Denmark',
      away: 'Norway',
      venue: 'Nordlys Arena',
      startsAt: at(16, 18),
      presaleUntil: at(6, 9),
      asset,
      sections: sections(asset),
      perFanCap: 4,
    },
  ];
}

export interface SeatRef {
  eventId: string;
  section: string;
  row: string;
  seat: string;
}

export const seatKey = (s: SeatRef) => `${s.eventId}/${s.section}/${s.row}/${s.seat}`;

export function* seatsOf(event: EventInfo, section: Section): Generator<SeatRef> {
  for (let r = 1; r <= section.rows; r++) {
    for (let n = 1; n <= section.seatsPerRow; n++) {
      yield { eventId: event.id, section: section.id, row: String(r), seat: String(n) };
    }
  }
}

export function capacity(event: EventInfo): number {
  return event.sections.reduce((sum, s) => sum + s.rows * s.seatsPerRow, 0);
}

export function sectionOf(event: EventInfo, sectionId: string): Section {
  const s = event.sections.find((x) => x.id === sectionId);
  if (!s) throw new Error(`no section ${sectionId} in ${event.id}`);
  return s;
}
