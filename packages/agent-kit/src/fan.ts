/**
 * A fan's agent, as a library any agent runtime can embed. It checks the box office before paying it, enrols its
 * owner once, buys within the owner's mandate, resells at face value, and makes gate passes. Every refusal comes
 * back with the box office's reasons, and every step is reported through `onStep` so a person can follow along.
 */
import { randomBytes } from 'node:crypto';
import type { AccountSigner } from '@concordium/web-sdk';
import {
  passChallenge, passWindow, publicKeyOf, signRequest,
  type Check, type CheckoutResult, type EnrollChallenge, type EventView, type Quote, type Zone,
} from '@stubborn/core';
import { x402Fetch, X402ClientError, type CredentialProofInfo } from '@stubborn/x402-ccd';
import { presentCredential } from '@stubborn/chain/presentation';
import { issuedCredentialFromJson, heldCredential } from '@stubborn/chain/issue';
import { explorer, revokeAsHolder } from '@stubborn/chain';
import { deepCheck, mcpCall } from '@stubborn/registry';
import type { AgentStore, HeldKey, HeldTicket } from './store.ts';

export interface Mandate {
  /** Most the owner lets the agent pay for one ticket, in minor units of the asset. */
  maxPerTicket: bigint;
  /** Most tickets per match. */
  maxTickets: number;
  asset: string;
  /** Zones the owner is happy to sit in (all when omitted). */
  zones?: Zone[];
}

export type Step = {
  at: string;
  kind: 'check' | 'call' | 'pay' | 'refusal' | 'info' | 'error';
  title: string;
  detail?: string;
  ok?: boolean;
  link?: string;
  data?: unknown;
};

/** The owner's side of enrolment: a zero-knowledge presentation from their own identity, for the box office's challenge. */
export interface OwnerPresenter {
  present(challenge: EnrollChallenge): Promise<string>;
}

export interface FanAgentOptions {
  boxOfficeUrl: string;
  agentId: string;
  /** Agent key K: bound to the owner in CIS-8, signs every request. */
  key: HeldKey;
  wallet: { address: string; signer: AccountSigner };
  store: AgentStore;
  mandate: Mandate;
  fetch?: typeof fetch;
  onStep?: (step: Step) => void;
  /**
   * Replaces the agent's own prover. The attack scenarios use it (a replayed or borrowed proof) to show the box
   * office refusing them; a real agent leaves it unset.
   */
  prover?: (ext: CredentialProofInfo, own: (ext: CredentialProofInfo) => Promise<string>) => Promise<string>;
}

export class RefusalError extends Error {
  constructor(readonly refusal: Check | undefined, readonly checks: Check[], readonly receipt?: string, readonly baselineOk?: boolean) {
    super(refusal ? `${refusal.code}: ${refusal.detail}` : 'refused');
  }
}

export class MandateError extends Error {}

export function newKeyPair(): HeldKey {
  const secret = randomBytes(32).toString('hex');
  return { secret, public: publicKeyOf(secret) };
}

export class FanAgent {
  private boxOfficeChecked: { at: number; ok: boolean; wallet: string; agentId: string } | null = null;
  private readonly fetch: typeof fetch;

  constructor(readonly opts: FanAgentOptions) {
    this.fetch = opts.fetch ?? fetch;
  }

  get state() {
    return this.opts.store.load();
  }

  private step(s: Omit<Step, 'at'>) {
    this.opts.onStep?.({ at: new Date().toISOString(), ...s });
  }

  private async call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    const text = body === undefined ? '' : JSON.stringify(body);
    const headers: Record<string, string> = method === 'GET' ? {} : { 'content-type': 'application/json' };
    Object.assign(headers, signRequest({ method, path, body: method === 'GET' ? '' : text, agentId: this.opts.agentId, key: this.opts.key }));
    const res = await this.fetch(`${this.opts.boxOfficeUrl}${path}`, { method, headers, body: method === 'GET' ? undefined : text });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (res.status === 403 && data.error === 'refused') {
      throw new RefusalError(data.refusal as Check, (data.checks as Check[]) ?? [], data.receipt as string);
    }
    if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${String(data.message ?? data.error ?? '')}`);
    return data as T;
  }

  // ---------------------------------------------------------------- the seller, checked first

  /** Before any money moves: is this box office a registered agent, run by a verified business, paid into its registered wallet? */
  async checkBoxOffice(): Promise<{ ok: boolean; agentId: string; wallet: string; checks: { check: string; ok: boolean; detail: string }[] }> {
    if (this.boxOfficeChecked && Date.now() - this.boxOfficeChecked.at < 60_000) {
      return { ok: this.boxOfficeChecked.ok, agentId: this.boxOfficeChecked.agentId, wallet: this.boxOfficeChecked.wallet, checks: [] };
    }
    const info = (await (await this.fetch(`${this.opts.boxOfficeUrl}/api/box-office`)).json()) as { agentId: string; wallet: string; badge: string };
    const report = await deepCheck(info.agentId, { expectPayTo: info.wallet, expectOwnerKind: 'business', requireSeparateWallet: true });
    // Second opinion from Concordium's hosted Agent Registry MCP service.
    let mcp: { badge_valid?: boolean; issues?: unknown[] } | null = null;
    try {
      mcp = await mcpCall<{ badge_valid?: boolean; issues?: unknown[] }>('check_badge', { id: info.badge ?? info.agentId });
    } catch {
      mcp = null;
    }
    if (mcp) this.step({ kind: 'check', ok: mcp.badge_valid !== false, title: 'Concordium’s Agent Registry MCP agrees', detail: `check_badge → ${mcp.badge_valid === false ? 'invalid' : 'valid'}` });
    this.boxOfficeChecked = { at: Date.now(), ok: report.ok && mcp?.badge_valid !== false, wallet: info.wallet, agentId: info.agentId };
    this.step({
      kind: 'check', ok: report.ok, title: `Box office is agent #${info.agentId}, run by a verified business`,
      detail: report.checks.filter((c) => !c.ok).map((c) => `${c.check}: ${c.detail}`).join('; ') || `${report.checks.length} registry checks passed`,
      link: explorer.account(info.wallet), data: report.checks,
    });
    return { ok: report.ok, agentId: info.agentId, wallet: info.wallet, checks: report.checks };
  }

  // ---------------------------------------------------------------- enrolment

  async enroll(owner: OwnerPresenter) {
    const challenge = await this.call<EnrollChallenge>('POST', '/api/enroll/challenge', {});
    this.step({ kind: 'call', title: 'Asked the box office what to prove', detail: `over ${challenge.asks.adult.minAge}? resident of ${challenge.asks.homeFan.countries.join('/')}? nothing else` });
    const presentation = await owner.present(challenge);
    this.step({ kind: 'info', title: 'Owner proved it with their Concordium identity', detail: 'zero-knowledge presentation: no name, no date of birth, no address' });
    const fanKey = newKeyPair();
    const result = await this.call<{ fanId: string; adult: boolean; homeFan: boolean; credential: CheckoutResult['tickets'][number]['credential']; receipt: string; checks: Check[] }>(
      'POST', '/api/enroll', { challengeId: challenge.challengeId, fanHolderKey: fanKey.public, presentation },
    );
    const state = this.state;
    state.fan = { fanId: result.fanId, adult: result.adult, homeFan: result.homeFan, key: fanKey, credential: result.credential, enrolledAt: new Date().toISOString(), receipt: result.receipt };
    this.opts.store.save(state);
    this.step({ kind: 'check', ok: true, title: 'Verified Fan credential issued to this agent', detail: `adult: ${result.adult ? 'yes' : 'no'} · home fan: ${result.homeFan ? 'yes' : 'no'}`, link: explorer.tx(result.credential.txHash) });
    return result;
  }

  /**
   * The owner's kill switch: revokes the agent's Verified Fan credential on chain (signed with the credential's own
   * key, relayed and paid by the agent's wallet). From the next block every box office that checks sees it revoked.
   */
  async revokeFan(reason = 'Withdrawn by the owner') {
    const fan = this.state.fan;
    if (!fan) throw new Error('nothing to revoke: this agent holds no Verified Fan credential');
    const c = issuedCredentialFromJson(fan.credential as never);
    this.step({ kind: 'call', title: 'Owner pulls the agent’s Verified Fan credential', detail: 'holder-signed revocation in the credential registry' });
    const r = await revokeAsHolder({ registry: c.registry, sender: this.opts.wallet, holder: fan.key, reason });
    const state = this.state;
    if (state.fan) Object.assign(state.fan, { revokedAt: new Date().toISOString(), revokeTx: r.txHash });
    this.opts.store.save(state);
    this.step({ kind: 'check', ok: true, title: 'Verified Fan credential revoked on chain', detail: 'any box office that checks now sees it revoked', link: explorer.tx(r.txHash) });
    return r;
  }

  // ---------------------------------------------------------------- buying

  async events(): Promise<EventView[]> {
    const r = (await (await this.fetch(`${this.opts.boxOfficeUrl}/api/events`)).json()) as { events: EventView[] };
    return r.events;
  }

  /** Buys `quantity` adjacent seats in a section, inside the mandate, paying over x402 with a fresh Verified Fan proof. */
  async buy(input: { eventId: string; section: string; quantity: number }): Promise<CheckoutResult> {
    const events = await this.events();
    const event = events.find((e) => e.id === input.eventId);
    const section = event?.sections.find((s) => s.id === input.section);
    if (!event || !section) throw new Error(`no section ${input.section} at ${input.eventId}`);
    this.enforceMandate(event, section.zone, BigInt(section.faceValue), input.quantity);
    const seller = await this.checkBoxOffice();
    if (!seller.ok) throw new MandateError('the box office failed its registry checks; not paying it');

    const keys = Array.from({ length: input.quantity }, newKeyPair);
    const quote = await this.call<Quote>('POST', '/api/quotes', { eventId: input.eventId, section: input.section, quantity: input.quantity, ticketKeys: keys.map((k) => k.public) });
    this.step({ kind: 'call', title: `Held ${quote.seats.length} seat(s) in ${section.name}`, detail: `row ${quote.seats[0].row}, seats ${quote.seats.map((s) => s.seat).join(', ')} · ${quote.amount} ${quote.asset} minor units` });
    if (quote.payTo !== seller.wallet) throw new MandateError('quote asks for payment to an account that is not the box office’s registered wallet');
    const state = this.state;
    state.pending[quote.id] = keys;
    this.opts.store.save(state);
    return this.checkout(quote, keys, { kind: 'sale' });
  }

  private enforceMandate(event: EventView, zone: Zone, price: bigint, quantity: number) {
    const m = this.opts.mandate;
    if (event.asset.id !== m.asset) throw new MandateError(`owner allows paying in ${m.asset}, this match is priced in ${event.asset.id}`);
    if (price > m.maxPerTicket) throw new MandateError(`ticket at ${price} is above the owner’s limit of ${m.maxPerTicket} per ticket`);
    const held = this.state.tickets.filter((t) => t.eventId === event.id && t.status === 'active').length;
    if (held + quantity > m.maxTickets) throw new MandateError(`owner allows ${m.maxTickets} tickets for this match; already holding ${held}`);
    if (m.zones && !m.zones.includes(zone)) throw new MandateError(`owner did not ask for seats in the ${zone} zone`);
  }

  /** A fresh Verified Fan presentation for one payment challenge, proving only what the credential says. */
  async proveFan(ext: CredentialProofInfo): Promise<string> {
    const fan = this.state.fan;
    if (!fan) throw new MandateError('this agent has not enrolled its owner yet');
    const want = ext.statements as { reveal: string[]; adult: boolean; homeFan: boolean };
    const held = heldCredential(issuedCredentialFromJson(fan.credential as never), fan.key);
    // The agent never claims what its credential does not say: it proves what it can and lets the box office decide.
    const canAdult = want.adult && fan.adult;
    const canHome = want.homeFan && fan.homeFan;
    const vp = await presentCredential({
      ...held,
      challenge: ext.challenge,
      statements: (b) => {
        for (const tag of want.reveal) b.revealAttribute(tag);
        if (canAdult) b.addRange('adult', 1n as never, 2n as never);
        if (canHome) b.addMembership('homeFan', [1n as never]);
      },
    });
    const missing = [want.adult && !canAdult && '18+', want.homeFan && !canHome && 'home-country residence'].filter(Boolean);
    this.step({
      kind: 'info',
      title: 'Proved Verified Fan status for this payment',
      detail: `reveals ${want.reveal.join(' + ')}${canAdult ? ' · proves 18+' : ''}${canHome ? ' · proves home-country resident' : ''}${missing.length ? ` · cannot prove ${missing.join(', ')}` : ''}; bound to this exact payment`,
    });
    return vp.toString();
  }

  private async checkout(quote: Quote, keys: HeldKey[], ctx: { kind: 'sale' | 'resale'; listingId?: string }): Promise<CheckoutResult> {
    const fan = this.state.fan;
    if (!fan) throw new MandateError('this agent has not enrolled its owner yet');
    const path = new URL(quote.checkout).pathname;
    const body = JSON.stringify({});
    const pay = x402Fetch({
      account: this.opts.wallet.address,
      signer: this.opts.wallet.signer,
      maxAmount: { asset: quote.asset, amount: quote.amount },
      fetch: this.fetch,
      fulfilIdentity: (ext: CredentialProofInfo) => (this.opts.prover ? this.opts.prover(ext, (e) => this.proveFan(e)) : this.proveFan(ext)),
    });
    let result;
    try {
      result = await pay(quote.checkout, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...signRequest({ method: 'POST', path, body, agentId: this.opts.agentId, key: this.opts.key }) },
        body,
      });
    } catch (e) {
      if (e instanceof X402ClientError) {
        this.step({ kind: 'refusal', ok: false, title: 'Agent refused to pay', detail: e.message });
        throw new MandateError(e.message);
      }
      throw e;
    }
    const data = (await result.response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!result.response.ok) {
      let parsed: { refusal?: Check; checks?: Check[]; receipt?: string; baseline?: { ok: boolean } } = {};
      try {
        parsed = typeof data.reason === 'string' ? JSON.parse(data.reason) : {};
      } catch {
        parsed = {};
      }
      const refusal = parsed.refusal ?? { code: 'sale.open', ok: false, detail: String(data.reason ?? data.error ?? result.response.status) };
      this.step({ kind: 'refusal', ok: false, title: 'Box office refused before any money moved', detail: `${refusal.code}: ${refusal.detail}`, data: parsed });
      throw new RefusalError(refusal as Check, parsed.checks ?? [], parsed.receipt, parsed.baseline?.ok);
    }
    const out = data as unknown as CheckoutResult & { payment: { explorer: string } };
    this.step({ kind: 'pay', ok: true, title: `Paid ${out.payment.amount} ${out.payment.asset} minor units over x402`, detail: 'network fee paid by the facilitator', link: out.payment.explorer });
    const state = this.state;
    delete state.pending[quote.id];
    out.tickets.forEach((t, i) => {
      state.tickets.push({ eventId: quote.eventId, seat: t.seat, key: keys[i], credential: t.credential, orderId: out.orderId, status: 'active', paymentTx: out.payment.tx, boughtAt: new Date().toISOString() });
      this.step({ kind: 'check', ok: true, title: `Ticket ${t.seat.section} row ${t.seat.row} seat ${t.seat.seat} issued to this agent`, detail: ctx.kind === 'resale' ? 'resale at face value; the seller’s ticket was revoked' : 'revocable ticket credential', link: explorer.tx(t.credential.txHash) });
    });
    this.opts.store.save(state);
    return out;
  }

  // ---------------------------------------------------------------- resale

  async listForResale(holderKey: string, price: bigint) {
    const ticket = this.state.tickets.find((t) => t.key.public === holderKey && t.status === 'active');
    if (!ticket) throw new Error('no active ticket with that key');
    const ch = await this.call<{ challengeId: string; challenge: string }>('POST', '/api/resale/challenge', { holderKey });
    const held = heldCredential(issuedCredentialFromJson(ticket.credential as never), ticket.key);
    const vp = await presentCredential({ ...held, challenge: ch.challenge, statements: (b) => { b.revealAttribute('eventId'); b.revealAttribute('section'); b.revealAttribute('row'); b.revealAttribute('seat'); } });
    const r = await this.call<{ listing: { id: string; price: string; face_value: string; pay_to: string } }>('POST', '/api/resale/listings', { challengeId: ch.challengeId, price: price.toString(), presentation: vp.toString() });
    const state = this.state;
    const t = state.tickets.find((x) => x.key.public === holderKey)!;
    t.status = 'listed';
    t.listingId = r.listing.id;
    this.opts.store.save(state);
    this.step({ kind: 'check', ok: true, title: `Listed ${ticket.seat.section} ${ticket.seat.row}/${ticket.seat.seat} for resale`, detail: `${r.listing.price} (face value ${r.listing.face_value}); buyer pays this agent’s wallet directly` });
    return r.listing;
  }

  async buyResale(listingId: string): Promise<CheckoutResult> {
    const key = newKeyPair();
    const quote = await this.call<Quote>('POST', `/api/resale/listings/${listingId}/quote`, { ticketKey: key.public });
    const events = await this.events();
    const event = events.find((e) => e.id === quote.eventId)!;
    const section = event.sections.find((s) => s.id === quote.section)!;
    this.enforceMandate(event, section.zone, BigInt(quote.amount), 1);
    this.step({ kind: 'call', title: `Resale quote for ${quote.section} row ${quote.seats[0].row} seat ${quote.seats[0].seat}`, detail: `${quote.amount} to the selling agent’s wallet` });
    const state = this.state;
    state.pending[quote.id] = [key];
    this.opts.store.save(state);
    return this.checkout(quote, [key], { kind: 'resale', listingId });
  }

  /** Marks tickets the box office no longer considers ours (resold) after a sync. */
  async sync() {
    const r = await this.call<{ tickets: { holder_key: string; status: string; entered_at: string | null }[] }>('GET', '/api/me/tickets');
    const live = new Map(r.tickets.map((t) => [t.holder_key, t]));
    const state = this.state;
    for (const t of state.tickets) {
      const row = live.get(t.key.public);
      if (row && row.status === 'revoked' && t.status !== 'sold') t.status = 'sold';
    }
    this.opts.store.save(state);
    return state.tickets;
  }

  // ---------------------------------------------------------------- gate

  /** A gate pass for the current time window: a fresh presentation that reveals the seat and nothing else. */
  async gatePass(holderKey: string, gateId: string, now = new Date()) {
    const ticket = this.state.tickets.find((t) => t.key.public === holderKey);
    if (!ticket) throw new Error('no ticket with that key');
    const window = passWindow(now);
    const challenge = passChallenge(ticket.eventId, gateId, window);
    const held = heldCredential(issuedCredentialFromJson(ticket.credential as never), ticket.key);
    const vp = await presentCredential({ ...held, challenge, statements: (b) => { b.revealAttribute('eventId'); b.revealAttribute('section'); b.revealAttribute('row'); b.revealAttribute('seat'); } });
    return { eventId: ticket.eventId, gateId, window, presentation: vp.toString() };
  }
}

export type { HeldTicket };
