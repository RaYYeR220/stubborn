// The two Web3 ID credential types the box office issues, their JSON schemas and wallet metadata.
// The JSON files under apps/web/public/schemas are generated from these definitions
// (scripts/write-schemas.ts) and are what the on-chain registries point at.
import type { CredentialSchemaSubject } from '@concordium/web-sdk';
import { type AttributeInput, type AttributeValues, normalizeAttributes } from '@stubborn/issuer/attributes';

/** Public origin of the web app that serves schemas and metadata. */
export const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL ?? 'https://stubborn-rayyer.vercel.app').replace(/\/+$/, '');

export const schemaBase = (base = PUBLIC_BASE_URL) => `${base}/schemas`;

/**
 * The box office's permanent testnet registries (created by scripts/cis4-e2e.ts, issuer = the box office
 * account, issuer key = secrets/issuer.json). Addresses and keys here are public.
 */
export const STUBBORN_REGISTRIES = {
    verifiedFan: { index: 13276n, subindex: 0n },
    ticket: { index: 13277n, subindex: 0n },
} as const;
export const STUBBORN_ISSUER_PUBLIC_KEY = 'a3700546a0f86be8dcf320299c9c5726a70c059cb700cc0f4fb232188b3d33d5';

export const CREDENTIAL_TYPES = {
    verifiedFan: 'StubbornVerifiedFan',
    ticket: 'StubbornTicket',
} as const;
export type CredentialKind = keyof typeof CREDENTIAL_TYPES;

/** URLs a registry and its credentials reference. */
export function credentialUrls(kind: CredentialKind, base = PUBLIC_BASE_URL) {
    const file = kind === 'verifiedFan' ? 'verified-fan' : 'ticket';
    return {
        schema: `${schemaBase(base)}/${file}.json`,
        credentialMetadata: `${schemaBase(base)}/${file}-metadata.json`,
        issuerMetadata: `${schemaBase(base)}/issuer.json`,
    };
}

// ---------------------------------------------------------------- attributes

export type VerifiedFanAttributes = {
    /** Random 16-character fan id, stable for this fan at this box office. */
    fanId: string;
    /** 1 if the fan proved they are 18 or older. */
    adult: 0 | 1;
    /** 1 if the fan proved residence in the home country. */
    homeFan: 0 | 1;
    /** CIS-8004 token id of the fan's agent. */
    agentId: bigint | number;
    /** When the fan first verified. */
    memberSince: Date;
};

export type TicketZone = 'home' | 'away' | 'side' | 'family' | 'lounge18';

export type TicketAttributes = {
    eventId: string;
    section: string;
    row: string;
    seat: string;
    zone: TicketZone;
    /** Face value in minor units of `currency`. */
    faceValue: bigint | number;
    currency: string;
    tier: string;
};

const VERIFIED_FAN_KEYS = ['fanId', 'adult', 'homeFan', 'agentId', 'memberSince'] as const;
const TICKET_KEYS = ['eventId', 'section', 'row', 'seat', 'zone', 'faceValue', 'currency', 'tier'] as const;

function exactly(kind: string, keys: readonly string[], attrs: Record<string, unknown>) {
    const missing = keys.filter((k) => attrs[k] === undefined);
    const extra = Object.keys(attrs).filter((k) => !keys.includes(k));
    if (missing.length || extra.length) {
        throw new Error(`${kind} attributes: missing [${missing.join(', ')}], unexpected [${extra.join(', ')}]`);
    }
}

/** Canonical Web3 ID values for a Verified Fan credential. */
export function verifiedFanValues(a: VerifiedFanAttributes): AttributeValues {
    exactly('VerifiedFan', VERIFIED_FAN_KEYS, a);
    if (a.adult !== 0 && a.adult !== 1) throw new Error('adult must be 0 or 1');
    if (a.homeFan !== 0 && a.homeFan !== 1) throw new Error('homeFan must be 0 or 1');
    if (!/^[A-Za-z0-9]{16}$/.test(a.fanId)) throw new Error('fanId must be 16 alphanumeric characters');
    return normalizeAttributes(a as unknown as Record<string, AttributeInput>);
}

/** Canonical Web3 ID values for a Ticket credential. */
export function ticketValues(a: TicketAttributes): AttributeValues {
    exactly('Ticket', TICKET_KEYS, a);
    return normalizeAttributes(a as unknown as Record<string, AttributeInput>);
}

/** A fresh random 16-character fan id. */
export function newFanId(): string {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}

// ---------------------------------------------------------------- schemas

type Prop =
    | { title: string; type: 'string' | 'integer'; description: string }
    | {
          title: string;
          type: 'object';
          description: string;
          properties: { type: { type: 'string'; const: 'date-time' }; timestamp: { type: 'string'; format: 'date-time' } };
          required: ['type', 'timestamp'];
      };

const str = (title: string, description: string): Prop => ({ title, type: 'string', description });
const int = (title: string, description: string): Prop => ({ title, type: 'integer', description });
const time = (title: string, description: string): Prop => ({
    title,
    type: 'object',
    description,
    properties: { type: { type: 'string', const: 'date-time' }, timestamp: { type: 'string', format: 'date-time' } },
    required: ['type', 'timestamp'],
});

function credentialSchema(id: string, name: string, description: string, attributes: Record<string, Prop>) {
    return {
        $id: id,
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        name,
        description,
        type: 'object',
        properties: {
            credentialSubject: {
                type: 'object',
                properties: {
                    id: { title: 'Credential subject id', type: 'string', description: 'Credential subject identifier' },
                    attributes: {
                        title: 'Attributes',
                        description: 'Credential attributes',
                        type: 'object',
                        properties: attributes,
                        required: Object.keys(attributes),
                    },
                },
                required: ['id', 'attributes'],
            },
        },
        required: ['credentialSubject'],
    };
}

export function verifiedFanSchema(base = PUBLIC_BASE_URL) {
    return credentialSchema(
        credentialUrls('verifiedFan', base).schema,
        CREDENTIAL_TYPES.verifiedFan,
        'A fan verified once with a Concordium identity proof. Held by the fan’s agent and revocable by the box office.',
        {
            fanId: str('Fan id', 'Random 16-character id for this fan at the box office'),
            adult: int('Adult', '1 if the fan proved they are 18 or older, otherwise 0'),
            homeFan: int('Home fan', '1 if the fan proved residence in the home country, otherwise 0'),
            agentId: int('Agent id', 'CIS-8004 token id of the agent acting for the fan'),
            memberSince: time('Member since', 'When the fan first verified'),
        }
    );
}

export function ticketSchema(base = PUBLIC_BASE_URL) {
    return credentialSchema(
        credentialUrls('ticket', base).schema,
        CREDENTIAL_TYPES.ticket,
        'A match ticket for one seat. Held by the fan’s agent, presented at the gate as a fresh zero-knowledge proof.',
        {
            eventId: str('Event', 'Event id, e.g. DEN-SWE-0412'),
            section: str('Section', 'Section id'),
            row: str('Row', 'Row number'),
            seat: str('Seat', 'Seat number'),
            zone: str('Zone', 'home, away, side, family or lounge18'),
            faceValue: int('Face value', 'Face value in minor units of the currency'),
            currency: str('Currency', 'Settlement asset, e.g. CCD'),
            tier: str('Tier', 'standard, centre or lounge'),
        }
    );
}

/** The `credentialSubject` part of a schema, for statement validation in the statement builder. */
export function subjectSchema(kind: CredentialKind): CredentialSchemaSubject {
    const schema = kind === 'verifiedFan' ? verifiedFanSchema() : ticketSchema();
    return schema.properties.credentialSubject as unknown as CredentialSchemaSubject;
}

// ---------------------------------------------------------------- metadata

/** CIS-4 issuer metadata (referenced by both registries). */
export function issuerMetadata(base = PUBLIC_BASE_URL) {
    return {
        name: 'Stubborn Box Office',
        description: 'Agentic box office for Nordlys Arena. Issues Verified Fan and Ticket credentials on Concordium.',
        url: base,
        icon: { url: `${schemaBase(base)}/logo.svg` },
    };
}

/** CIS-4 credential metadata: how wallets display a credential. */
export function credentialMetadata(kind: CredentialKind, base = PUBLIC_BASE_URL) {
    return kind === 'verifiedFan'
        ? {
              title: 'Verified Fan',
              logo: { url: `${schemaBase(base)}/logo.svg` },
              background_color: '#0B3D2E',
          }
        : {
              title: 'Match Ticket',
              logo: { url: `${schemaBase(base)}/logo.svg` },
              background_color: '#1B2A4A',
          };
}

/** Every public file under apps/web/public/schemas, keyed by file name. */
export function publicSchemaFiles(base = PUBLIC_BASE_URL): Record<string, unknown> {
    return {
        'verified-fan.json': verifiedFanSchema(base),
        'ticket.json': ticketSchema(base),
        'verified-fan-metadata.json': credentialMetadata('verifiedFan', base),
        'ticket-metadata.json': credentialMetadata('ticket', base),
        'issuer.json': issuerMetadata(base),
    };
}
