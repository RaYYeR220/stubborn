/**
 * Box office state on the host: seats, fans, orders, tickets, resale listings, the receipt log and its anchors.
 * The chain is the source of truth for who holds which credential and which payments settled; this database is
 * the box office's own book of what it sold to whom, and every row that matters is also in a signed receipt.
 */
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { GENESIS, makeReceipt, type Receipt, type ReceiptBody, type EventInfo, seatsOf } from '@stubborn/core';

export type SeatStatus = 'free' | 'held' | 'sold';

export interface TicketRow {
  holder_key: string;
  event_id: string;
  section: string;
  row: string;
  seat: string;
  agent_id: string;
  fan_id: string;
  registry: string;
  register_tx: string | null;
  status: 'active' | 'revoked';
  entered_at: string | null;
  order_id: string;
  face_value: string;
}

export interface FanRow {
  fan_id: string;
  agent_id: string;
  holder_key: string;
  owner_account: string;
  adult: number;
  home_fan: number;
  credential_tx: string | null;
  issued_at: string;
  status: 'active' | 'revoked';
}

export interface ListingRow {
  id: string;
  holder_key: string;
  event_id: string;
  section: string;
  row: string;
  seat: string;
  seller_agent_id: string;
  pay_to: string;
  price: string;
  face_value: string;
  status: 'open' | 'sold' | 'withdrawn';
  created_at: string;
  buyer_agent_id: string | null;
  payment_tx: string | null;
  reserved_by?: string | null;
  reserved_until?: string | null;
}

export class BoxOfficeDb {
  readonly db: DatabaseSync;

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    this.migrate();
  }

  private migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS seats (
        event_id TEXT NOT NULL, section TEXT NOT NULL, row TEXT NOT NULL, seat TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'free', holder_key TEXT, agent_id TEXT, hold_until TEXT,
        PRIMARY KEY (event_id, section, row, seat));
      CREATE INDEX IF NOT EXISTS seats_by_section ON seats (event_id, section, status);
      CREATE TABLE IF NOT EXISTS fans (
        fan_id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, holder_key TEXT NOT NULL UNIQUE, owner_account TEXT NOT NULL,
        adult INTEGER NOT NULL, home_fan INTEGER NOT NULL, credential_tx TEXT, issued_at TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active');
      CREATE INDEX IF NOT EXISTS fans_by_agent ON fans (agent_id);
      CREATE TABLE IF NOT EXISTS orders (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, event_id TEXT NOT NULL, agent_id TEXT NOT NULL, fan_id TEXT NOT NULL,
        payer TEXT, pay_to TEXT, amount TEXT NOT NULL, asset TEXT NOT NULL, tx TEXT, status TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS tickets (
        holder_key TEXT PRIMARY KEY, event_id TEXT NOT NULL, section TEXT NOT NULL, row TEXT NOT NULL, seat TEXT NOT NULL,
        agent_id TEXT NOT NULL, fan_id TEXT NOT NULL, registry TEXT NOT NULL, register_tx TEXT, status TEXT NOT NULL,
        entered_at TEXT, order_id TEXT NOT NULL, face_value TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS tickets_by_fan ON tickets (event_id, fan_id, status);
      CREATE TABLE IF NOT EXISTS listings (
        id TEXT PRIMARY KEY, holder_key TEXT NOT NULL, event_id TEXT NOT NULL, section TEXT NOT NULL, row TEXT NOT NULL,
        seat TEXT NOT NULL, seller_agent_id TEXT NOT NULL, pay_to TEXT NOT NULL, price TEXT NOT NULL, face_value TEXT NOT NULL,
        status TEXT NOT NULL, created_at TEXT NOT NULL, buyer_agent_id TEXT, payment_tx TEXT);
      CREATE UNIQUE INDEX IF NOT EXISTS listings_one_open_per_ticket ON listings (holder_key) WHERE status = 'open';
      CREATE TABLE IF NOT EXISTS receipts (seq INTEGER PRIMARY KEY, hash TEXT NOT NULL UNIQUE, kind TEXT NOT NULL,
        event_id TEXT, agent_id TEXT, json TEXT NOT NULL, anchor_id INTEGER);
      CREATE TABLE IF NOT EXISTS anchors (id INTEGER PRIMARY KEY AUTOINCREMENT, first_seq INTEGER NOT NULL,
        last_seq INTEGER NOT NULL, root TEXT NOT NULL, payload TEXT NOT NULL, tx TEXT, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS challenges (id TEXT PRIMARY KEY, kind TEXT NOT NULL, challenge TEXT NOT NULL,
        data TEXT NOT NULL, expires_at TEXT NOT NULL, used INTEGER NOT NULL DEFAULT 0);
    `);
    // Columns added after the first deployment (each ALTER fails harmlessly once applied).
    for (const ddl of [`ALTER TABLE listings ADD COLUMN reserved_by TEXT`, `ALTER TABLE listings ADD COLUMN reserved_until TEXT`]) {
      try {
        this.db.exec(ddl);
      } catch {
        // already there
      }
    }
  }

  private depth = 0;

  /** Runs `fn` in one transaction; a nested call joins the outer one, so the whole unit commits or rolls back together. */
  tx<T>(fn: () => T): T {
    if (this.depth > 0) {
      this.depth++;
      try {
        return fn();
      } finally {
        this.depth--;
      }
    }
    this.db.exec('BEGIN IMMEDIATE');
    this.depth = 1;
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    } finally {
      this.depth = 0;
    }
  }

  // ---- events and seats ----
  upsertEvent(event: EventInfo) {
    const json = JSON.stringify(event, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
    this.tx(() => {
      this.db.prepare('INSERT INTO events (id, json) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json').run(event.id, json);
      const ins = this.db.prepare('INSERT OR IGNORE INTO seats (event_id, section, row, seat) VALUES (?, ?, ?, ?)');
      for (const section of event.sections) for (const s of seatsOf(event, section)) ins.run(s.eventId, s.section, s.row, s.seat);
    });
  }

  eventJson(id: string): string | undefined {
    return (this.db.prepare('SELECT json FROM events WHERE id = ?').get(id) as { json: string } | undefined)?.json;
  }

  eventIds(): string[] {
    return (this.db.prepare('SELECT id FROM events ORDER BY id').all() as { id: string }[]).map((r) => r.id);
  }

  availability(eventId: string): { section: string; free: number; held: number; sold: number }[] {
    return this.db
      .prepare(
        `SELECT section, SUM(status = 'free') AS free, SUM(status = 'held') AS held, SUM(status = 'sold') AS sold
         FROM seats WHERE event_id = ? GROUP BY section ORDER BY section`,
      )
      .all(eventId) as { section: string; free: number; held: number; sold: number }[];
  }

  seatMap(eventId: string): { section: string; row: string; seat: string; status: SeatStatus }[] {
    return this.db.prepare('SELECT section, row, seat, status FROM seats WHERE event_id = ?').all(eventId) as never;
  }

  /** Releases expired holds, then holds `n` adjacent free seats in one row of the section (best rows first). */
  holdSeats(eventId: string, section: string, n: number, agentId: string, holdSeconds = 120): { row: string; seat: string }[] | null {
    return this.tx(() => {
      const now = new Date();
      this.db.prepare(`UPDATE seats SET status = 'free', agent_id = NULL, hold_until = NULL WHERE status = 'held' AND hold_until < ?`).run(now.toISOString());
      const free = this.db
        .prepare(`SELECT row, seat FROM seats WHERE event_id = ? AND section = ? AND status = 'free' ORDER BY CAST(row AS INTEGER), CAST(seat AS INTEGER)`)
        .all(eventId, section) as { row: string; seat: string }[];
      const byRow = new Map<string, number[]>();
      for (const s of free) byRow.set(s.row, [...(byRow.get(s.row) ?? []), Number(s.seat)]);
      for (const [row, seats] of byRow) {
        for (let i = 0; i + n <= seats.length; i++) {
          const run = seats.slice(i, i + n);
          if (run[run.length - 1] - run[0] === n - 1) {
            const until = new Date(now.getTime() + holdSeconds * 1000).toISOString();
            const upd = this.db.prepare(`UPDATE seats SET status = 'held', agent_id = ?, hold_until = ? WHERE event_id = ? AND section = ? AND row = ? AND seat = ?`);
            for (const seat of run) upd.run(agentId, until, eventId, section, row, String(seat));
            return run.map((seat) => ({ row, seat: String(seat) }));
          }
        }
      }
      return null;
    });
  }

  /** Releases seats this agent still holds (never a sold seat, never someone else's hold). */
  releaseSeats(eventId: string, section: string, seats: { row: string; seat: string }[], agentId: string) {
    const upd = this.db.prepare(`UPDATE seats SET status = 'free', agent_id = NULL, hold_until = NULL, holder_key = NULL WHERE event_id = ? AND section = ? AND row = ? AND seat = ? AND status = 'held' AND agent_id = ?`);
    this.tx(() => seats.forEach((s) => upd.run(eventId, section, s.row, s.seat, agentId)));
  }

  /** Sells a seat this agent holds; false if the hold was lost (expired and taken by someone else). */
  markSold(eventId: string, section: string, row: string, seat: string, holderKey: string, agentId: string): boolean {
    return (
      this.db
        .prepare(`UPDATE seats SET status = 'sold', holder_key = ?, agent_id = ?, hold_until = NULL WHERE event_id = ? AND section = ? AND row = ? AND seat = ? AND status = 'held' AND agent_id = ?`)
        .run(holderKey, agentId, eventId, section, row, seat, agentId).changes === 1
    );
  }

  /** Hands a sold seat from one ticket to another (resale); false if the seat is no longer the seller's. */
  transferSeat(eventId: string, section: string, row: string, seat: string, fromHolder: string, toHolder: string, toAgent: string): boolean {
    return (
      this.db
        .prepare(`UPDATE seats SET holder_key = ?, agent_id = ? WHERE event_id = ? AND section = ? AND row = ? AND seat = ? AND status = 'sold' AND holder_key = ?`)
        .run(toHolder, toAgent, eventId, section, row, seat, fromHolder).changes === 1
    );
  }

  /** Seats an agent currently holds (unexpired), across all its quotes. */
  heldByAgent(agentId: string): number {
    return (this.db.prepare(`SELECT COUNT(*) AS n FROM seats WHERE status = 'held' AND agent_id = ? AND hold_until >= ?`).get(agentId, new Date().toISOString()) as { n: number }).n;
  }

  order(id: string): { id: string; status: string; payer: string | null; amount: string; asset: string; tx: string | null; kind: string } | undefined {
    return this.db.prepare('SELECT * FROM orders WHERE id = ?').get(id) as never;
  }

  ordersWithStatus(status: string): { id: string; kind: string; event_id: string; agent_id: string; payer: string | null; amount: string; asset: string; tx: string | null; created_at: string }[] {
    return this.db.prepare('SELECT * FROM orders WHERE status = ? ORDER BY created_at').all(status) as never;
  }

  // ---- fans ----
  insertFan(f: FanRow) {
    this.db
      .prepare(`INSERT INTO fans (fan_id, agent_id, holder_key, owner_account, adult, home_fan, credential_tx, issued_at, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(f.fan_id, f.agent_id, f.holder_key, f.owner_account, f.adult, f.home_fan, f.credential_tx, f.issued_at, f.status);
  }
  fanByAgent(agentId: string): FanRow | undefined {
    return this.db.prepare(`SELECT * FROM fans WHERE agent_id = ? AND status = 'active' ORDER BY issued_at DESC LIMIT 1`).get(agentId) as FanRow | undefined;
  }
  fan(fanId: string): FanRow | undefined {
    return this.db.prepare('SELECT * FROM fans WHERE fan_id = ?').get(fanId) as FanRow | undefined;
  }
  setFanStatus(fanId: string, status: 'active' | 'revoked') {
    this.db.prepare('UPDATE fans SET status = ? WHERE fan_id = ?').run(status, fanId);
  }

  // ---- orders and tickets ----
  insertOrder(o: { id: string; kind: 'sale' | 'resale'; event_id: string; agent_id: string; fan_id: string; payer: string | null; pay_to: string | null; amount: string; asset: string; tx: string | null; status: string }) {
    this.db
      .prepare(`INSERT INTO orders (id, kind, event_id, agent_id, fan_id, payer, pay_to, amount, asset, tx, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(o.id, o.kind, o.event_id, o.agent_id, o.fan_id, o.payer, o.pay_to, o.amount, o.asset, o.tx, o.status, new Date().toISOString());
  }
  setOrder(id: string, status: string, tx?: string | null) {
    this.db.prepare('UPDATE orders SET status = ?, tx = COALESCE(?, tx) WHERE id = ?').run(status, tx ?? null, id);
  }
  insertTicket(t: TicketRow) {
    this.db
      .prepare(`INSERT INTO tickets (holder_key, event_id, section, row, seat, agent_id, fan_id, registry, register_tx, status, entered_at, order_id, face_value) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(t.holder_key, t.event_id, t.section, t.row, t.seat, t.agent_id, t.fan_id, t.registry, t.register_tx, t.status, t.entered_at, t.order_id, t.face_value);
  }
  ticket(holderKey: string): TicketRow | undefined {
    return this.db.prepare('SELECT * FROM tickets WHERE holder_key = ?').get(holderKey) as TicketRow | undefined;
  }
  ticketsOfAgent(agentId: string): TicketRow[] {
    return this.db.prepare(`SELECT * FROM tickets WHERE agent_id = ? ORDER BY event_id, section, CAST(row AS INTEGER), CAST(seat AS INTEGER)`).all(agentId) as unknown as TicketRow[];
  }
  heldByFan(eventId: string, fanId: string): number {
    return (this.db.prepare(`SELECT COUNT(*) AS n FROM tickets WHERE event_id = ? AND fan_id = ? AND status = 'active'`).get(eventId, fanId) as { n: number }).n;
  }
  setTicketStatus(holderKey: string, status: 'active' | 'revoked') {
    this.db.prepare('UPDATE tickets SET status = ? WHERE holder_key = ?').run(status, holderKey);
  }
  markEntered(holderKey: string, at: string): boolean {
    const r = this.db.prepare(`UPDATE tickets SET entered_at = ? WHERE holder_key = ? AND entered_at IS NULL AND status = 'active'`).run(at, holderKey);
    return r.changes === 1;
  }

  // ---- resale ----
  insertListing(l: ListingRow) {
    this.db
      .prepare(`INSERT INTO listings (id, holder_key, event_id, section, row, seat, seller_agent_id, pay_to, price, face_value, status, created_at, buyer_agent_id, payment_tx) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(l.id, l.holder_key, l.event_id, l.section, l.row, l.seat, l.seller_agent_id, l.pay_to, l.price, l.face_value, l.status, l.created_at, l.buyer_agent_id, l.payment_tx);
  }
  listing(id: string): ListingRow | undefined {
    return this.db.prepare('SELECT * FROM listings WHERE id = ?').get(id) as ListingRow | undefined;
  }
  openListings(eventId?: string): ListingRow[] {
    return (eventId
      ? this.db.prepare(`SELECT * FROM listings WHERE status = 'open' AND event_id = ? ORDER BY created_at`).all(eventId)
      : this.db.prepare(`SELECT * FROM listings WHERE status = 'open' ORDER BY created_at`).all()) as unknown as ListingRow[];
  }
  /** Reserves an open listing for one quote; false if another unexpired quote holds it. */
  reserveListing(id: string, quoteId: string, seconds: number): boolean {
    const now = new Date();
    return (
      this.db
        .prepare(`UPDATE listings SET reserved_by = ?, reserved_until = ? WHERE id = ? AND status = 'open' AND (reserved_by IS NULL OR reserved_until < ?)`)
        .run(quoteId, new Date(now.getTime() + seconds * 1000).toISOString(), id, now.toISOString()).changes === 1
    );
  }

  listingReservedFor(id: string, quoteId: string): boolean {
    const l = this.db.prepare(`SELECT status, reserved_by FROM listings WHERE id = ?`).get(id) as { status: string; reserved_by: string | null } | undefined;
    return !!l && l.status === 'open' && l.reserved_by === quoteId;
  }

  openListingForTicket(holderKey: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM listings WHERE holder_key = ? AND status = 'open'`).get(holderKey);
  }

  /** Marks an open listing sold; false if someone else got there first. */
  closeListing(id: string, buyerAgentId: string, paymentTx: string): boolean {
    return this.db.prepare(`UPDATE listings SET status = 'sold', buyer_agent_id = ?, payment_tx = ? WHERE id = ? AND status = 'open'`).run(buyerAgentId, paymentTx, id).changes === 1;
  }
  withdrawListing(id: string) {
    this.db.prepare(`UPDATE listings SET status = 'withdrawn' WHERE id = ? AND status = 'open'`).run(id);
  }

  // ---- challenges (single use) ----
  putChallenge(id: string, kind: string, challenge: string, data: unknown, ttlSeconds: number) {
    this.db
      .prepare('INSERT INTO challenges (id, kind, challenge, data, expires_at) VALUES (?, ?, ?, ?, ?)')
      .run(id, kind, challenge, JSON.stringify(data), new Date(Date.now() + ttlSeconds * 1000).toISOString());
  }
  /** Consumes a challenge once; null if unknown, used or expired. */
  takeChallenge(id: string, kind: string): { challenge: string; data: unknown } | null {
    return this.tx(() => {
      const row = this.db.prepare('SELECT * FROM challenges WHERE id = ? AND kind = ?').get(id, kind) as { challenge: string; data: string; expires_at: string; used: number } | undefined;
      if (!row || row.used || new Date(row.expires_at) < new Date()) return null;
      this.db.prepare('UPDATE challenges SET used = 1 WHERE id = ?').run(id);
      return { challenge: row.challenge, data: JSON.parse(row.data) };
    });
  }

  // ---- receipts ----
  appendReceipt(body: ReceiptBody, boxOfficeSecret: string): Receipt {
    return this.tx(() => {
      const last = this.db.prepare('SELECT seq, hash FROM receipts ORDER BY seq DESC LIMIT 1').get() as { seq: number; hash: string } | undefined;
      const r = makeReceipt(body, (last?.seq ?? 0) + 1, last?.hash ?? GENESIS, boxOfficeSecret);
      this.db.prepare('INSERT INTO receipts (seq, hash, kind, event_id, agent_id, json) VALUES (?, ?, ?, ?, ?, ?)').run(r.seq, r.hash, r.kind, r.eventId, r.agent.tokenId, JSON.stringify(r));
      return r;
    });
  }
  setAgentSignature(seq: number, sig: string) {
    const row = this.db.prepare('SELECT json FROM receipts WHERE seq = ?').get(seq) as { json: string } | undefined;
    if (!row) return;
    const r = JSON.parse(row.json) as Receipt;
    r.agentSig = sig;
    this.db.prepare('UPDATE receipts SET json = ? WHERE seq = ?').run(JSON.stringify(r), seq);
  }
  receipts(opts: { after?: number; limit?: number; kind?: string; eventId?: string } = {}): Receipt[] {
    const rows = this.db
      .prepare(
        `SELECT json FROM receipts WHERE seq > ? AND (? IS NULL OR kind = ?) AND (? IS NULL OR event_id = ?) ORDER BY seq DESC LIMIT ?`,
      )
      .all(opts.after ?? 0, opts.kind ?? null, opts.kind ?? null, opts.eventId ?? null, opts.eventId ?? null, opts.limit ?? 100) as { json: string }[];
    return rows.map((r) => JSON.parse(r.json));
  }
  receiptByHash(hash: string): (Receipt & { anchor_id: number | null }) | undefined {
    const row = this.db.prepare('SELECT json, anchor_id FROM receipts WHERE hash = ?').get(hash) as { json: string; anchor_id: number | null } | undefined;
    return row ? { ...JSON.parse(row.json), anchor_id: row.anchor_id } : undefined;
  }
  unanchored(): { seq: number; hash: string }[] {
    return this.db.prepare('SELECT seq, hash FROM receipts WHERE anchor_id IS NULL ORDER BY seq').all() as { seq: number; hash: string }[];
  }
  batchHashes(anchorId: number): string[] {
    return (this.db.prepare('SELECT hash FROM receipts WHERE anchor_id = ? ORDER BY seq').all(anchorId) as { hash: string }[]).map((r) => r.hash);
  }
  insertAnchor(a: { first_seq: number; last_seq: number; root: string; payload: string; tx: string | null }): number {
    return this.tx(() => {
      const r = this.db
        .prepare('INSERT INTO anchors (first_seq, last_seq, root, payload, tx, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(a.first_seq, a.last_seq, a.root, a.payload, a.tx, new Date().toISOString());
      const id = Number(r.lastInsertRowid);
      this.db.prepare('UPDATE receipts SET anchor_id = ? WHERE seq BETWEEN ? AND ?').run(id, a.first_seq, a.last_seq);
      return id;
    });
  }
  setAnchorTx(id: number, tx: string) {
    this.db.prepare('UPDATE anchors SET tx = ? WHERE id = ?').run(tx, id);
  }
  anchor(id: number): { id: number; first_seq: number; last_seq: number; root: string; payload: string; tx: string | null; created_at: string } | undefined {
    return this.db.prepare('SELECT * FROM anchors WHERE id = ?').get(id) as never;
  }
  anchors(limit = 50) {
    return this.db.prepare('SELECT * FROM anchors ORDER BY id DESC LIMIT ?').all(limit) as { id: number; first_seq: number; last_seq: number; root: string; payload: string; tx: string | null; created_at: string }[];
  }

  stats() {
    const count = (sql: string, ...args: (string | number)[]) => (this.db.prepare(sql).get(...args) as { n: number }).n;
    const refusals = this.db
      .prepare(`SELECT json_extract(json, '$.checks') AS checks FROM receipts WHERE kind = 'refusal'`)
      .all() as { checks: string }[];
    const byCode: Record<string, number> = {};
    for (const r of refusals) {
      const first = (JSON.parse(r.checks) as { code: string; ok: boolean }[]).find((c) => !c.ok);
      if (first) byCode[first.code] = (byCode[first.code] ?? 0) + 1;
    }
    return {
      sold: count(`SELECT COUNT(*) AS n FROM tickets`),
      active: count(`SELECT COUNT(*) AS n FROM tickets WHERE status = 'active'`),
      resales: count(`SELECT COUNT(*) AS n FROM listings WHERE status = 'sold'`),
      entries: count(`SELECT COUNT(*) AS n FROM tickets WHERE entered_at IS NOT NULL`),
      fans: count(`SELECT COUNT(*) AS n FROM fans WHERE status = 'active'`),
      refusals: refusals.length,
      refusalsByCheck: byCode,
      receipts: count(`SELECT COUNT(*) AS n FROM receipts`),
      anchors: count(`SELECT COUNT(*) AS n FROM anchors WHERE tx IS NOT NULL`),
    };
  }
}
