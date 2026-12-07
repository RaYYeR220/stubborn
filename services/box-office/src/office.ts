/**
 * The box office: who may buy, what they get, and the record of it.
 *
 * Money moves over x402 (see app.ts); this module decides, issues and records. Every decision is made from chain
 * state read at that moment (the Agent Registry and the credential registries) plus a zero-knowledge presentation
 * the buying agent made for this exact purchase, and every outcome, a sale or a refusal, is written to the receipt
 * log that is anchored on chain.
 */
import { randomUUID } from 'node:crypto';
import {
  acceptedChallenges, anchorPayload, badgeOnly, decide, listingChecks, merkleRoot, sectionOf,
  type Check, type Decision, type EventInfo, type FanClaims, type IssuedCredential as IssuedCredentialView, type Policy,
  type ReceiptBody, type RegistryFacts, type Quote,
} from '@stubborn/core';
import { registerData, revokeAsIssuer, grpc, submit, waitFinalized, type RegistryAddress, type Sender } from '@stubborn/chain';
import { verifyPresentationOnChain, newChallenge, type VerifiedCredential } from '@stubborn/chain/presentation';
import { issueCredential, issuedCredentialToJson, type IssuedCredential } from '@stubborn/chain/issue';
import { STUBBORN_REGISTRIES, verifiedFanValues, ticketValues, newFanId } from '@stubborn/chain/credentials';
import { AccountAddress, CcdAmount, CredentialRegistrationId, DataBlob, Transaction } from '@concordium/web-sdk';
import type { BoxOfficeDb, ListingRow, TicketRow } from './db.ts';

export interface KeyPair {
  secret: string;
  public: string;
}

/** Registry facts about an agent, as the box office reads them before dealing (see @stubborn/registry deepCheck). */
export interface AgentFactsReader {
  facts(tokenId: string, ctx: { requestKey: string; payer?: string }): Promise<RegistryFacts & { checks: Check[]; wallet: string | null }>;
}

export interface OfficeConfig {
  db: BoxOfficeDb;
  events: EventInfo[];
  policy: Policy;
  /** The box office's issuer account (business identity) — signs registry and anchor transactions. */
  issuerAccount: Sender;
  /** The registries' issuer key (commits and signs credential attributes). */
  issuerKey: KeyPair;
  /** The box office agent's own key: signs receipts. */
  receiptKey: KeyPair;
  boxOffice: { agentId: string; wallet: string; walletSender: Sender };
  agents: AgentFactsReader;
  homeCountries: string[];
  publicUrl: string;
}

/** Delivery cannot complete after payment; the caller refunds. */
export class DeliveryError extends Error {}

/** A problem with the request itself; its message is safe to show the caller. */
export class BadRequest extends Error {}

export class RefusedError extends Error {
  constructor(readonly decision: Decision, readonly receipt?: string) {
    super(decision.refusal?.detail ?? 'refused');
  }
}

/** A quote lives long enough to verify and settle; its seats are held a little longer than that. */
const QUOTE_SECONDS = 150;
const HOLD_SECONDS = 240;

const registryKey = (r: RegistryAddress) => `${r.index}:${r.subindex}`;
const issuedView = (c: IssuedCredential): IssuedCredentialView => JSON.parse(issuedCredentialToJson(c));

export class Office {
  constructor(readonly cfg: OfficeConfig) {
    for (const e of cfg.events) cfg.db.upsertEvent(e);
  }

  event(id: string): EventInfo {
    const e = this.cfg.events.find((x) => x.id === id);
    if (!e) throw new Error(`unknown event ${id}`);
    return e;
  }

  receipt(body: Omit<ReceiptBody, 'at'>): string {
    return this.cfg.db.appendReceipt({ ...body, at: new Date().toISOString() }, this.cfg.receiptKey.secret).hash;
  }

  // ------------------------------------------------------------------ enrolment

  enrollChallenge(agentId: string, requestKey: string) {
    const challenge = newChallenge();
    const challengeId = randomUUID();
    const ttl = 600;
    this.cfg.db.putChallenge(challengeId, 'enroll', challenge, { agentId, requestKey }, ttl);
    return {
      challengeId,
      challenge,
      asks: { adult: { minAge: 18 }, homeFan: { countries: this.cfg.homeCountries } },
      expiresAt: new Date(Date.now() + ttl * 1000).toISOString(),
    };
  }

  /**
   * The owner proves, from their own Concordium identity, what they choose to share (over 18, resident of the home
   * country). The proof must come from the account that owns the agent in the registry. The box office then issues
   * a Verified Fan credential to a key the agent generated for it, holding only the derived facts.
   */
  async enroll(input: { agentId: string; requestKey: string; challengeId: string; fanHolderKey: string; presentation: unknown }) {
    const ch = this.cfg.db.takeChallenge(input.challengeId, 'enroll');
    const data = ch?.data as { agentId: string; requestKey: string } | undefined;
    const fail = (code: Check['code'], detail: string, checks: Check[] = []) => {
      const all = [...checks, { code, ok: false, detail }];
      const decision: Decision = { ok: false, checks: all, refusal: all[all.length - 1] };
      const receipt = this.receipt({ kind: 'refusal', eventId: 'enrolment', agent: { tokenId: input.agentId, owner: null, key: input.requestKey }, checks: all });
      throw new RefusedError(decision, receipt);
    };
    if (!ch || !data || data.agentId !== input.agentId || data.requestKey !== input.requestKey) {
      fail('fan.credential', 'enrolment challenge unknown, used, expired or issued to another agent');
    }
    if (!/^[0-9a-f]{64}$/i.test(input.fanHolderKey)) fail('fan.credential', 'fan holder key must be a 32-byte hex ed25519 public key');

    const agent = await this.cfg.agents.facts(input.agentId, { requestKey: input.requestKey });
    const regChecks = agent.checks.filter((c) => c.code.startsWith('agent.') || c.code === 'owner.identity');
    const firstBad = regChecks.find((c) => !c.ok);
    if (firstBad) fail(firstBad.code, firstBad.detail, regChecks);

    const verdict = await verifyPresentationOnChain(input.presentation as string, {
      expectedChallenge: ch!.challenge,
      trustedIdps: this.cfg.policy.acceptedProviders,
    });
    if (!verdict.ok) fail('fan.credential', `owner proof rejected: ${verdict.reason}`, regChecks);
    const cred = verdict.credentials.find((c) => c.kind === 'account');
    if (!cred) fail('fan.credential', 'the proof must come from a Concordium account', regChecks);

    const owner = await accountOfCredential(cred!.holder);
    if (!owner || owner !== agent.ownerAccount) {
      fail('fan.credential', 'the proof was made by an account that does not own this agent', regChecks);
    }
    const { adult, homeFan } = provenFacts(cred!, this.cfg.homeCountries, new Date());

    const existing = this.cfg.db.fanByAgent(input.agentId);
    const fanId = existing?.fan_id ?? newFanId();
    const now = new Date();
    const issued = await issueCredential({
      kind: 'verifiedFan',
      holderPubKey: input.fanHolderKey,
      values: verifiedFanValues({ fanId, adult: adult ? 1 : 0, homeFan: homeFan ? 1 : 0, agentId: BigInt(input.agentId), memberSince: now }),
      issuerAccount: this.cfg.issuerAccount,
      issuerKey: this.cfg.issuerKey,
      validUntil: new Date(now.getTime() + 365 * 24 * 3600 * 1000),
    });
    if (existing) this.cfg.db.setFanStatus(existing.fan_id, 'revoked');
    this.cfg.db.db.prepare('DELETE FROM fans WHERE fan_id = ?').run(fanId);
    this.cfg.db.insertFan({
      fan_id: fanId, agent_id: input.agentId, holder_key: input.fanHolderKey.toLowerCase(), owner_account: owner!,
      adult: adult ? 1 : 0, home_fan: homeFan ? 1 : 0, credential_tx: issued.txHash, issued_at: now.toISOString(), status: 'active',
    });
    const checks: Check[] = [
      ...regChecks,
      { code: 'fan.credential', ok: true, detail: `owner proved: ${[adult && 'over 18', homeFan && `resident of ${this.cfg.homeCountries.join('/')}`].filter(Boolean).join(', ') || 'nothing beyond a verified identity'}` },
    ];
    const receipt = this.receipt({
      kind: 'enrollment', eventId: 'enrolment', agent: { tokenId: input.agentId, owner: owner!, key: input.requestKey },
      credential: { registry: registryKey(issued.registry), holder: issued.holderId, tx: issued.txHash }, checks,
    });
    return { fanId, adult, homeFan, credential: issuedView(issued), receipt, checks };
  }

  // ------------------------------------------------------------------ quotes

  /** Holds adjacent seats for two minutes and prices them at face value. */
  quote(input: { agentId: string; requestKey: string; eventId: string; section: string; quantity: number; ticketKeys: string[] }): Quote {
    const event = this.event(input.eventId);
    const section = sectionOf(event, input.section);
    if (!Number.isInteger(input.quantity) || input.quantity < 1 || input.quantity > event.perFanCap) throw new BadRequest(`quantity must be 1..${event.perFanCap}`);
    const keys = (Array.isArray(input.ticketKeys) ? input.ticketKeys : []).map((k) => String(k).toLowerCase());
    if (keys.length !== input.quantity || new Set(keys).size !== keys.length || keys.some((k) => !/^[0-9a-f]{64}$/.test(k))) {
      throw new BadRequest('one distinct 32-byte hex ticket key per seat is required');
    }
    if (keys.some((k) => this.cfg.db.ticket(k))) throw new BadRequest('a ticket key was already used');
    // An agent cannot sit on more seats at once than a fan may buy: holds are not a way to empty a section.
    if (this.cfg.db.heldByAgent(input.agentId) + input.quantity > event.perFanCap) throw new BadRequest(`this agent already holds seats; at most ${event.perFanCap} at a time`);
    const seats = this.cfg.db.holdSeats(event.id, section.id, input.quantity, input.agentId, HOLD_SECONDS);
    if (!seats) throw new BadRequest(`no ${input.quantity} adjacent seats left in ${section.name}`);
    const amount = section.faceValue * BigInt(input.quantity);
    const id = randomUUID();
    const expiresAt = new Date(Date.now() + QUOTE_SECONDS * 1000).toISOString();
    this.cfg.db.putChallenge(id, 'quote', '-', { id, kind: 'sale', ...input, ticketKeys: keys, seats, amount: amount.toString(), payTo: this.cfg.boxOffice.wallet }, QUOTE_SECONDS);
    return {
      id, kind: 'sale', eventId: event.id, section: section.id, seats, amount: amount.toString(), asset: event.asset.id,
      payTo: this.cfg.boxOffice.wallet, expiresAt, checkout: `${this.cfg.publicUrl}/api/quotes/${id}/checkout`,
    };
  }

  /** Peeks a quote without consuming it (the paywall prices the checkout from it). */
  peekQuote(id: string): QuoteRecord | null {
    const row = this.cfg.db.db.prepare(`SELECT data, expires_at, used FROM challenges WHERE id = ? AND kind = 'quote'`).get(id) as { data: string; expires_at: string; used: number } | undefined;
    if (!row || row.used || new Date(row.expires_at) < new Date()) return null;
    return JSON.parse(row.data) as QuoteRecord;
  }

  /** What the presentation for this quote must prove: always the fan id and agent id, plus the zone's facts. */
  requiredFanStatements(q: QuoteRecord) {
    const section = sectionOf(this.event(q.eventId), q.section);
    return {
      registry: STUBBORN_REGISTRIES.verifiedFan,
      reveal: ['fanId', 'agentId'] as const,
      adult: section.zone === 'lounge18',
      homeFan: section.zone === 'home',
    };
  }

  /** Reads a fan presentation into claims, never trusting anything the presentation does not prove. */
  async fanClaims(presentation: unknown, challenge: string): Promise<FanClaims> {
    const v = await verifyPresentationOnChain(presentation as string, { expectedChallenge: challenge, trustedRegistries: [STUBBORN_REGISTRIES.verifiedFan] });
    const none: FanClaims = { valid: false, status: 'unknown', fanId: null, adult: false, homeFan: false, agentId: null, holderKey: null };
    if (!v.ok) return { ...none, status: v.code === 'not-active' ? 'revoked' : 'unknown', reason: `${v.code}: ${v.reason}` };
    const c = v.credentials.find((x) => x.kind === 'web3' && x.registry && registryKey(x.registry) === registryKey(STUBBORN_REGISTRIES.verifiedFan));
    if (!c) return { ...none, reason: 'no Verified Fan credential in the presentation' };
    const fanId = typeof c.revealed.fanId === 'string' ? c.revealed.fanId : null;
    const agentId = toBig(c.revealed.agentId);
    if (!fanId || agentId === null) return { ...none, reason: 'the presentation must reveal the fan id and the agent id' };
    const proof = {
      credentialId: c.id,
      registry: c.registry ? registryKey(c.registry) : '',
      status: c.status,
      proven: (c.statement as unknown as Atomic[]).map((st) => ({
        type: st.type,
        attribute: st.attributeTag,
        detail: st.type === 'AttributeInRange' ? `${String(toBig(st.lower))} ≤ ${st.attributeTag} < ${String(toBig(st.upper))}` : st.type === 'AttributeInSet' ? `${st.attributeTag} ∈ {${(st.set ?? []).map((x) => String(toBig(x) ?? x)).join(', ')}}` : undefined,
      })),
      revealed: Object.fromEntries(Object.entries(c.revealed).map(([k, v]) => [k, String(toBig(v) ?? v)])),
    };
    return {
      proof,
      valid: true,
      status: c.status === 'Active' ? 'active' : c.status === 'Revoked' ? 'revoked' : c.status === 'Expired' ? 'expired' : 'not-yet-active',
      fanId, agentId,
      adult: provesAtLeast(c, 'adult', 1n),
      homeFan: provesIn(c, 'homeFan', 1n),
      holderKey: c.holder.toLowerCase(),
    };
  }

  /** Runs every check for a paid request before any money moves. */
  async decideCheckout(q: QuoteRecord, ctx: { requestKey: string; payer: string; presentation: unknown; challenge: string }): Promise<{ decision: Decision; fan: FanClaims; registry: RegistryFacts; baseline: Decision; proof: ReceiptBody['proof'] }> {
    const event = this.event(q.eventId);
    const section = sectionOf(event, q.section);
    if (q.kind === 'resale' && !this.cfg.db.listingReservedFor(q.listingId!, q.id)) throw new BadRequest('this listing is no longer reserved for this quote');
    const [agent, fan] = await Promise.all([
      this.cfg.agents.facts(q.agentId, { requestKey: ctx.requestKey, payer: ctx.payer }),
      this.fanClaims(ctx.presentation, ctx.challenge),
    ]);
    const onRecord = this.cfg.db.fanByAgent(q.agentId);
    const held = fan.fanId ? this.cfg.db.heldByFan(event.id, fan.fanId) : 0;
    const decision = decide(agent, fan, {
      event, section, quantity: q.seats.length, alreadyHeld: held, now: new Date(), requestKey: ctx.requestKey,
      fanHolderOnRecord: onRecord?.holder_key ?? null,
    }, this.cfg.policy);
    // Registry checks the box office ran beyond the four in `decide` (module, standards, card fetch…) are kept in the record.
    const extra = agent.checks.filter((c) => !decision.checks.some((d) => d.code === c.code));
    return { decision: { ...decision, checks: [...decision.checks, ...extra] }, fan, registry: agent, baseline: badgeOnly(agent), proof: this.proofRecord(q, fan, ctx.challenge) };
  }

  refuse(q: QuoteRecord, decision: Decision, ctx: { requestKey: string; owner: string | null; proof?: ReceiptBody['proof'] }): string {
    // A refused quote is dead: consume it so it cannot be paid later, and give its seats back.
    this.cfg.db.takeChallenge(q.id, 'quote');
    if (q.kind === 'sale') this.cfg.db.releaseSeats(q.eventId, q.section, q.seats, q.agentId);
    return this.receipt({
      kind: 'refusal', eventId: q.eventId, seat: q.seats[0] ? { section: q.section, ...q.seats[0] } : undefined,
      agent: { tokenId: q.agentId, owner: ctx.owner, key: ctx.requestKey }, checks: decision.checks, proof: ctx.proof,
    });
  }

  /** The proof part of a receipt: asked vs proven vs revealed, plus everything the credential holds that stayed hidden. */
  proofRecord(q: QuoteRecord, fan: FanClaims, challenge: string): ReceiptBody['proof'] {
    const need = this.requiredFanStatements(q);
    const attributes = ['fanId', 'adult', 'homeFan', 'agentId', 'memberSince'];
    const revealed = fan.proof?.revealed ?? {};
    const touched = new Set([...Object.keys(revealed), ...(fan.proof?.proven ?? []).map((p) => p.attribute)]);
    return {
      challenge,
      asked: { reveal: [...need.reveal], adult: need.adult, homeFan: need.homeFan },
      credential: fan.proof ? { id: fan.proof.credentialId, registry: fan.proof.registry, status: fan.proof.status } : undefined,
      proven: (fan.proof?.proven ?? []).filter((p) => p.type !== 'RevealAttribute'),
      revealed,
      notRevealed: attributes.filter((a) => !touched.has(a)),
    };
  }

  /** After the payment settled: issue one ticket credential per seat and record the sale (or the resale hand-over). */
  async fulfil(q: QuoteRecord, ctx: { requestKey: string; owner: string | null; fanId: string; payment: { tx: string; payer: string; payTo: string; amount: string; asset: string }; checks: Check[]; proof?: ReceiptBody['proof'] }) {
    const event = this.event(q.eventId);
    const section = sectionOf(event, q.section);
    const orderId = q.id;
    // Everything that makes this order the only claim on these seats happens in one transaction: the quote is
    // consumed, the seats (or the listing) are still this agent's, and the fan is still within the cap.
    let seller: ListingRow | undefined;
    this.cfg.db.tx(() => {
      if (!this.cfg.db.takeChallenge(q.id, 'quote')) throw new DeliveryError('quote already used or expired');
      const held = this.cfg.db.heldByFan(event.id, ctx.fanId);
      if (held + q.seats.length > event.perFanCap) throw new DeliveryError(`fan would hold ${held + q.seats.length} of ${event.perFanCap}`);
      if (q.kind === 'resale') {
        seller = this.cfg.db.listing(q.listingId!);
        if (!seller || seller.reserved_by !== q.id || !this.cfg.db.closeListing(seller.id, q.agentId, ctx.payment.tx)) throw new DeliveryError('listing is no longer reserved for this quote');
      } else {
        const free = this.cfg.db.db
          .prepare(`SELECT COUNT(*) AS n FROM seats WHERE event_id = ? AND section = ? AND status = 'held' AND agent_id = ? AND (${q.seats.map(() => '(row = ? AND seat = ?)').join(' OR ')})`)
          .get(event.id, section.id, q.agentId, ...q.seats.flatMap((x) => [x.row, x.seat])) as { n: number };
        if (free.n !== q.seats.length) throw new DeliveryError('the seat hold expired before payment settled');
      }
      this.cfg.db.insertOrder({ id: orderId, kind: q.kind, event_id: event.id, agent_id: q.agentId, fan_id: ctx.fanId, payer: ctx.payment.payer, pay_to: ctx.payment.payTo, amount: q.amount, asset: event.asset.id, tx: ctx.payment.tx, status: 'paid' });
    });

    let revokeTx: string | undefined;
    if (q.kind === 'resale' && seller) {
      const r = await revokeAsIssuer({ registry: STUBBORN_REGISTRIES.ticket, issuerAccount: this.cfg.issuerAccount, holderPubKey: seller.holder_key, reason: 'resold' });
      revokeTx = r.txHash;
      this.cfg.db.setTicketStatus(seller.holder_key, 'revoked');
    }

    const validUntil = new Date(new Date(event.startsAt).getTime() + 6 * 3600 * 1000);
    const issued = await Promise.all(q.seats.map((s, i) => issueCredential({
      kind: 'ticket',
      holderPubKey: q.ticketKeys[i],
      values: ticketValues({ eventId: event.id, section: section.id, row: s.row, seat: s.seat, zone: section.zone, faceValue: section.faceValue, currency: event.asset.id, tier: section.tier }),
      issuerAccount: this.cfg.issuerAccount,
      issuerKey: this.cfg.issuerKey,
      validUntil,
    })));
    this.cfg.db.tx(() => {
      issued.forEach((c, i) => {
        const s = q.seats[i];
        const ok = seller
          ? this.cfg.db.transferSeat(event.id, section.id, s.row, s.seat, seller.holder_key, c.holderId, q.agentId)
          : this.cfg.db.markSold(event.id, section.id, s.row, s.seat, c.holderId, q.agentId);
        if (!ok) throw new DeliveryError(`seat ${s.row}/${s.seat} is no longer available`);
        this.cfg.db.insertTicket({
          holder_key: c.holderId, event_id: event.id, section: section.id, row: s.row, seat: s.seat, agent_id: q.agentId, fan_id: ctx.fanId,
          registry: registryKey(c.registry), register_tx: c.txHash, status: 'active', entered_at: null, order_id: orderId, face_value: section.faceValue.toString(),
        });
      });
    });
    this.cfg.db.setOrder(orderId, 'fulfilled');
    const receipt = this.receipt({
      kind: q.kind, eventId: event.id, seat: { section: section.id, ...q.seats[0] },
      agent: { tokenId: q.agentId, owner: ctx.owner, key: ctx.requestKey },
      counterparty: seller ? { tokenId: seller.seller_agent_id, owner: null } : undefined,
      payment: ctx.payment,
      credential: { registry: registryKey(STUBBORN_REGISTRIES.ticket), holder: issued.map((c) => c.holderId).join(','), tx: issued.map((c) => c.txHash).join(',') },
      checks: [...ctx.checks, ...(revokeTx ? [{ code: 'resale.holds' as const, ok: true, detail: `seller's ticket revoked in ${revokeTx}` }] : [])],
      proof: ctx.proof,
    });
    return {
      orderId,
      tickets: issued.map((c, i) => ({ seat: { section: section.id, ...q.seats[i] }, credential: issuedView(c) })),
      receipt,
      revokeTx,
    };
  }

  /**
   * Gives a settled payment back when the box office cannot deliver after taking it (a failure after settlement).
   * The box office's own wallet pays the refund, so a buyer is never left without either the seats or the money.
   */
  async refund(q: QuoteRecord, ctx: { requestKey: string; owner: string | null; payment: { tx: string; payer: string; payTo: string; amount: string; asset: string }; error: string }) {
    // Only money the box office itself received is refunded from its wallet. A resale paid the seller directly,
    // so a failed hand-over is recorded for review instead of being paid out of the house wallet.
    const paidToUs = ctx.payment.payTo === this.cfg.boxOffice.wallet;
    let refundTx: string | null = null;
    if (paidToUs) {
      try {
        refundTx = await transferBack(this.cfg.boxOffice.walletSender, ctx.payment.payer, BigInt(ctx.payment.amount), ctx.payment.asset, `refund:${q.id}`);
      } catch (e) {
        refundTx = null;
        ctx.error += `; refund failed: ${(e as Error).message}`;
      }
    }
    const status = !paidToUs ? 'needs-review' : refundTx ? 'refunded' : 'refund-failed';
    const existing = this.cfg.db.order(q.id);
    if (existing) {
      // An order row means this quote reached delivery; it is the record of what happened, so keep the seats as they are.
      this.cfg.db.setOrder(q.id, status, null);
    } else {
      this.cfg.db.insertOrder({ id: q.id, kind: q.kind, event_id: q.eventId, agent_id: q.agentId, fan_id: '', payer: ctx.payment.payer, pay_to: ctx.payment.payTo, amount: ctx.payment.amount, asset: ctx.payment.asset, tx: ctx.payment.tx, status });
      if (q.kind === 'sale') this.cfg.db.releaseSeats(q.eventId, q.section, q.seats, q.agentId);
    }
    const receipt = this.receipt({
      kind: 'refusal', eventId: q.eventId, seat: { section: q.section, ...q.seats[0] },
      agent: { tokenId: q.agentId, owner: ctx.owner, key: ctx.requestKey }, payment: ctx.payment,
      checks: [{ code: 'sale.open', ok: false, detail: `could not deliver after payment (${ctx.error}); ${refundTx ? `refunded in ${refundTx}` : paidToUs ? 'refund pending' : 'held for review'}` }],
    });
    return { refundTx, receipt };
  }

  /** Retries refunds that failed (the node or the wallet was unavailable at the time). */
  async retryFailedRefunds(): Promise<number> {
    let done = 0;
    for (const o of this.cfg.db.ordersWithStatus('refund-failed')) {
      if (!o.payer) continue;
      try {
        const tx = await transferBack(this.cfg.boxOffice.walletSender, o.payer, BigInt(o.amount), o.asset, `refund:${o.id}`);
        this.cfg.db.setOrder(o.id, 'refunded', null);
        this.receipt({ kind: 'refusal', eventId: o.event_id, agent: { tokenId: o.agent_id, owner: null, key: null }, payment: { tx: o.tx ?? '', payer: o.payer, payTo: this.cfg.boxOffice.wallet, amount: o.amount, asset: o.asset }, checks: [{ code: 'sale.open', ok: false, detail: `refund completed in ${tx}` }] });
        done++;
      } catch {
        // try again on the next round
      }
    }
    return done;
  }

  // ------------------------------------------------------------------ resale

  listingChallenge(agentId: string, requestKey: string, holderKey: string) {
    const t = this.cfg.db.ticket(holderKey.toLowerCase());
    if (!t || t.agent_id !== agentId || t.status !== 'active') throw new BadRequest('this agent holds no active ticket with that key');
    if (this.cfg.db.openListingForTicket(t.holder_key)) throw new BadRequest('this ticket is already listed');
    const challenge = newChallenge();
    const id = randomUUID();
    this.cfg.db.putChallenge(id, 'listing', challenge, { agentId, requestKey, holderKey: t.holder_key }, 300);
    return { challengeId: id, challenge };
  }

  async createListing(input: { agentId: string; requestKey: string; challengeId: string; price: string; presentation: unknown }) {
    const ch = this.cfg.db.takeChallenge(input.challengeId, 'listing');
    const data = ch?.data as { agentId: string; requestKey: string; holderKey: string } | undefined;
    if (!ch || !data || data.agentId !== input.agentId || data.requestKey !== input.requestKey) throw new BadRequest('listing challenge unknown, used or expired');
    if (!/^\d{1,20}$/.test(String(input.price))) throw new BadRequest('price must be a whole number of minor units');
    const t = this.cfg.db.ticket(data.holderKey)!;
    const event = this.event(t.event_id);
    const section = sectionOf(event, t.section);
    const v = await verifyPresentationOnChain(input.presentation as string, { expectedChallenge: ch.challenge, trustedRegistries: [STUBBORN_REGISTRIES.ticket] });
    const holds = v.ok && v.credentials.some((c) => c.holder.toLowerCase() === t.holder_key && c.status === 'Active');
    const agent = await this.cfg.agents.facts(input.agentId, { requestKey: input.requestKey });
    const price = BigInt(String(input.price));
    const checks: Check[] = [
      ...agent.checks.filter((c) => ['agent.active', 'agent.keyBinding'].includes(c.code)),
      ...listingChecks({ event, section, price, sellerHolds: holds, now: new Date() }),
    ];
    const bad = checks.find((c) => !c.ok);
    if (bad || !agent.wallet) {
      const decision: Decision = { ok: false, checks, refusal: bad ?? { code: 'agent.wallet', ok: false, detail: 'seller agent has no registered wallet' } };
      const receipt = this.receipt({ kind: 'refusal', eventId: event.id, seat: { section: t.section, row: t.row, seat: t.seat }, agent: { tokenId: input.agentId, owner: agent.ownerAccount, key: input.requestKey }, checks });
      throw new RefusedError(decision, receipt);
    }
    const listing: ListingRow = {
      id: randomUUID(), holder_key: t.holder_key, event_id: event.id, section: t.section, row: t.row, seat: t.seat,
      seller_agent_id: input.agentId, pay_to: agent.wallet!, price: price.toString(), face_value: section.faceValue.toString(),
      status: 'open', created_at: new Date().toISOString(), buyer_agent_id: null, payment_tx: null,
    };
    try {
      this.cfg.db.insertListing(listing);
    } catch {
      throw new BadRequest('this ticket is already listed');
    }
    return { listing, checks };
  }

  resaleQuote(input: { agentId: string; requestKey: string; listingId: string; ticketKey: string }): Quote {
    const l = this.cfg.db.listing(input.listingId);
    if (!l || l.status !== 'open') throw new BadRequest('listing is not open');
    if (l.seller_agent_id === input.agentId) throw new BadRequest('an agent cannot buy its own listing');
    const key = String(input.ticketKey ?? '').toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(key) || this.cfg.db.ticket(key)) throw new BadRequest('a fresh 32-byte hex ticket key is required');
    const id = randomUUID();
    // One live quote per listing: whoever reserves it first may pay for it; the reservation lapses with the quote.
    if (!this.cfg.db.reserveListing(l.id, id, QUOTE_SECONDS)) throw new BadRequest('someone else is buying this listing right now');
    const seats = [{ row: l.row, seat: l.seat }];
    this.cfg.db.putChallenge(id, 'quote', '-', { id, kind: 'resale', listingId: l.id, agentId: input.agentId, requestKey: input.requestKey, eventId: l.event_id, section: l.section, quantity: 1, ticketKeys: [key], seats, amount: l.price, payTo: l.pay_to }, QUOTE_SECONDS);
    const event = this.event(l.event_id);
    return { id, kind: 'resale', eventId: l.event_id, section: l.section, seats, amount: l.price, asset: event.asset.id, payTo: l.pay_to, expiresAt: new Date(Date.now() + QUOTE_SECONDS * 1000).toISOString(), checkout: `${this.cfg.publicUrl}/api/quotes/${id}/checkout` };
  }

  // ------------------------------------------------------------------ gate

  async scan(input: { gateId: string; eventId: string; presentation: unknown }) {
    const event = this.event(input.eventId);
    const v = await verifyPresentationOnChain(input.presentation as string, {
      expectedChallenge: acceptedChallenges(event.id, input.gateId, new Date()),
      trustedRegistries: [STUBBORN_REGISTRIES.ticket],
    });
    const record = (ok: boolean, detail: string, t?: TicketRow) => this.receipt({
      kind: ok ? 'entry' : 'refusal', eventId: event.id, seat: t ? { section: t.section, row: t.row, seat: t.seat } : undefined,
      agent: { tokenId: t?.agent_id ?? null, owner: null, key: null }, credential: t ? { registry: t.registry, holder: t.holder_key } : undefined,
      checks: [{ code: 'fan.credential', ok, detail: `gate ${input.gateId}: ${detail}` }],
    });
    if (!v.ok) {
      const reason = v.code === 'wrong-challenge' ? 'stale-pass' : v.code === 'not-active' ? 'revoked' : 'invalid-proof';
      return { ok: false as const, reason, detail: v.reason, receipt: record(false, v.reason) };
    }
    const c = v.credentials[0] as VerifiedCredential;
    const t = this.cfg.db.ticket(c.holder.toLowerCase());
    if (!t) return { ok: false as const, reason: 'unknown-ticket', detail: 'not a ticket this box office issued', receipt: record(false, 'unknown ticket') };
    if (String(c.revealed.eventId ?? '') !== event.id || t.event_id !== event.id) return { ok: false as const, reason: 'wrong-event', detail: 'ticket is for another match', receipt: record(false, 'wrong event', t) };
    if (t.status !== 'active') return { ok: false as const, reason: 'revoked', detail: 'ticket was resold or returned', receipt: record(false, 'revoked ticket', t) };
    if (!this.cfg.db.markEntered(t.holder_key, new Date().toISOString())) return { ok: false as const, reason: 'already-entered', detail: 'this ticket has already been scanned in', receipt: record(false, 'already entered', t) };
    return { ok: true as const, seat: { section: t.section, row: t.row, seat: t.seat }, holder: t.holder_key, receipt: record(true, `admitted to ${t.section} row ${t.row} seat ${t.seat}`, t) };
  }

  // ------------------------------------------------------------------ anchoring

  /** Anchors all receipts not yet anchored: one Merkle root in one RegisterData transaction. */
  async anchorPending(): Promise<{ anchorId: number; tx: string; count: number } | null> {
    const pending = this.cfg.db.unanchored();
    if (pending.length === 0) return null;
    const root = merkleRoot(pending.map((r) => r.hash));
    const first = pending[0].seq;
    const last = pending[pending.length - 1].seq;
    const payload = anchorPayload(root, first, last, pending[pending.length - 1].hash);
    // The batch is recorded only once the chain has it; a failed write leaves the receipts for the next round.
    const r = await registerData(this.cfg.issuerAccount, payload);
    const anchorId = this.cfg.db.insertAnchor({ first_seq: first, last_seq: last, root, payload, tx: r.txHash });
    return { anchorId, tx: r.txHash, count: pending.length };
  }
}

export interface QuoteRecord {
  id: string;
  kind: 'sale' | 'resale';
  listingId?: string;
  agentId: string;
  requestKey: string;
  eventId: string;
  section: string;
  quantity: number;
  ticketKeys: string[];
  seats: { row: string; seat: string }[];
  amount: string;
  payTo: string;
}

// ------------------------------------------------------------------ helpers

async function transferBack(from: Sender, to: string, amount: bigint, asset: string, memo: string): Promise<string> {
  if (asset !== 'CCD') {
    const { tokenRefund } = await import('./refund-plt.ts');
    return tokenRefund(from, to, amount, asset, memo);
  }
  const hash = await submit(from, (header) =>
    Transaction.transfer({ amount: CcdAmount.fromMicroCcd(amount), toAddress: AccountAddress.fromBase58(to) }, new DataBlob(cborText(memo)))
      .addMetadata(header)
      .build(),
  );
  const r = await waitFinalized(hash);
  return r.txHash;
}

/** A memo as CBOR text (major type 3), the encoding wallets display as text. */
function cborText(text: string): ArrayBuffer {
  const bytes = Buffer.from(text, 'utf8');
  const head = bytes.length < 24 ? Buffer.from([0x60 + bytes.length]) : bytes.length < 256 ? Buffer.from([0x78, bytes.length]) : Buffer.from([0x79, bytes.length >> 8, bytes.length & 0xff]);
  const out = Buffer.concat([head, bytes]);
  return out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength) as ArrayBuffer;
}

async function accountOfCredential(credId: string): Promise<string | null> {
  try {
    const info = await grpc().getAccountInfo(CredentialRegistrationId.fromHexString(credId));
    return info.accountAddress.address;
  } catch {
    return null;
  }
}

type Atomic = { type: string; attributeTag: string; lower?: unknown; upper?: unknown; set?: unknown[] };

/** What an owner's account proof established: a dob range ending at least 18 years ago; residence within the home set. */
export function provenFacts(c: VerifiedCredential, homeCountries: string[], now: Date) {
  const statements = c.statement as unknown as Atomic[];
  const cutoff = new Date(Date.UTC(now.getUTCFullYear() - 18, now.getUTCMonth(), now.getUTCDate() + 1));
  const cutoffStr = `${cutoff.getUTCFullYear()}${String(cutoff.getUTCMonth() + 1).padStart(2, '0')}${String(cutoff.getUTCDate()).padStart(2, '0')}`;
  const adult = statements.some((s) => s.type === 'AttributeInRange' && s.attributeTag === 'dob' && String(s.upper) <= cutoffStr);
  const homeFan = statements.some(
    (s) => s.type === 'AttributeInSet' && s.attributeTag === 'countryOfResidence' && Array.isArray(s.set) && s.set.length > 0 && s.set.every((x) => homeCountries.includes(String(x))),
  );
  return { adult, homeFan };
}

/** Integers in statements may arrive as bigint, number, decimal string or `{ $u64 }`. */
function toBig(v: unknown): bigint | null {
  try {
    if (typeof v === 'bigint') return v;
    if (typeof v === 'number' || typeof v === 'string') return BigInt(v);
    if (v && typeof v === 'object' && '$u64' in v) return BigInt((v as { $u64: string }).$u64);
  } catch {
    return null;
  }
  return null;
}

function provesAtLeast(c: VerifiedCredential, tag: string, min: bigint): boolean {
  return (c.statement as unknown as Atomic[]).some((s) => {
    const lower = toBig(s.lower);
    return s.type === 'AttributeInRange' && s.attributeTag === tag && lower !== null && lower >= min;
  });
}

function provesIn(c: VerifiedCredential, tag: string, value: bigint): boolean {
  return (c.statement as unknown as Atomic[]).some(
    (s) => s.type === 'AttributeInSet' && s.attributeTag === tag && Array.isArray(s.set) && s.set.length === 1 && toBig(s.set[0]) === value,
  );
}
