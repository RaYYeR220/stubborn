/**
 * Entry. The fan's phone shows a pass that changes every few seconds: a fresh zero-knowledge presentation of the
 * ticket credential, answering a challenge derived from the event, the gate and the current time window. A
 * screenshot stops working within one window, a revoked ticket stops working at once, and the scanner learns the
 * seat and nothing about the person.
 */
import { sha256hex } from './receipts.ts';

export const PASS_WINDOW_SECONDS = 15;

export function passWindow(now: Date, windowSeconds = PASS_WINDOW_SECONDS): number {
  return Math.floor(now.getTime() / 1000 / windowSeconds);
}

/** The 32-byte challenge (hex) a pass must answer for one event, gate and window. */
export function passChallenge(eventId: string, gateId: string, window: number): string {
  return sha256hex(`stubborn-gate:v1|${eventId}|${gateId}|${window}`);
}

/** Challenges a scanner accepts at `now`: the current window and the one before it (clock drift, slow scans). */
export function acceptedChallenges(eventId: string, gateId: string, now: Date, windowSeconds = PASS_WINDOW_SECONDS): string[] {
  const w = passWindow(now, windowSeconds);
  return [passChallenge(eventId, gateId, w), passChallenge(eventId, gateId, w - 1)];
}

export type EntryVerdict =
  | { ok: true; seat: { section: string; row: string; seat: string }; holder: string }
  | { ok: false; reason: 'invalid-proof' | 'stale-pass' | 'wrong-event' | 'revoked' | 'already-entered' | 'unknown-ticket'; detail: string };
