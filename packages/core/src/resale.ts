/**
 * Resale between fans, at face value or less. The box office never holds the money: the buying agent pays the
 * selling agent's registered wallet directly over x402, and the box office only re-issues the ticket to the buyer
 * once that payment has settled. A listing above face value cannot be created, so a ticket bought to flip has
 * nowhere to go.
 */
import type { Check } from './rules.ts';
import type { EventInfo, Section, SeatRef } from './venue.ts';

export interface Listing {
  id: string;
  seat: SeatRef;
  /** Credential id (holder key, hex) of the ticket being sold. */
  ticketHolderKey: string;
  sellerAgentId: bigint;
  /** The selling agent's registered payment wallet; the buyer pays this account directly. */
  payTo: string;
  price: bigint;
  faceValue: bigint;
  createdAt: string;
  status: 'open' | 'sold' | 'withdrawn';
}

export function listingChecks(opts: { event: EventInfo; section: Section; price: bigint; sellerHolds: boolean; now: Date }): Check[] {
  const { section, price, sellerHolds, event, now } = opts;
  return [
    { code: 'resale.holds', ok: sellerHolds, detail: sellerHolds ? 'seller proved it holds this ticket' : 'seller could not prove it holds this ticket' },
    {
      code: 'sale.open',
      ok: now < new Date(event.startsAt),
      detail: now < new Date(event.startsAt) ? 'before puck drop' : 'the match has started',
    },
    {
      code: 'resale.price',
      ok: price > 0n && price <= section.faceValue,
      detail: price > section.faceValue ? `asking ${price} above face value ${section.faceValue}` : price > 0n ? 'at or below face value' : 'price must be positive',
    },
  ];
}

/** A resale is a credential hand-over: revoke the seller's ticket, issue the same seat to the buyer's agent. */
export interface Handover {
  listingId: string;
  fromHolderKey: string;
  toHolderKey: string;
  paymentTx: string;
  revokeTx?: string;
  issueTx?: string;
}
