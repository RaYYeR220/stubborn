// Web3 ID attribute values and their canonical form.
//
// On chain and inside proofs an attribute is one of:
//   - a UTF-8 string of at most 31 bytes,
//   - an unsigned 64-bit integer,
//   - a timestamp, written as { type: 'date-time', timestamp: ISO-8601 }.
// Callers may also pass plain numbers and Dates; they are normalised here so the issuer,
// the holder and the verifier all see exactly the same values.

export const MAX_STRING_BYTES = 31;
export const MAX_U64 = 2n ** 64n - 1n;

export type TimestampAttribute = { type: 'date-time'; timestamp: string };
/** Canonical attribute value, as used by `@concordium/web-sdk` Web3 ID functions. */
export type AttributeValue = string | bigint | TimestampAttribute;
/** Anything that normalises to an {@link AttributeValue}. */
export type AttributeInput = AttributeValue | number | Date;
export type AttributeValues = Record<string, AttributeValue>;

export class InvalidAttributeError extends Error {
    constructor(
        readonly attribute: string,
        message: string
    ) {
        super(`attribute "${attribute}": ${message}`);
        this.name = 'InvalidAttributeError';
    }
}

export function isTimestampAttribute(v: unknown): v is TimestampAttribute {
    return (
        typeof v === 'object' &&
        v !== null &&
        (v as TimestampAttribute).type === 'date-time' &&
        typeof (v as TimestampAttribute).timestamp === 'string'
    );
}

/** Normalises one attribute value, throwing {@link InvalidAttributeError} if it cannot be represented. */
export function normalizeAttribute(name: string, value: AttributeInput): AttributeValue {
    if (typeof value === 'string') {
        const bytes = Buffer.byteLength(value, 'utf8');
        if (bytes > MAX_STRING_BYTES) throw new InvalidAttributeError(name, `string is ${bytes} bytes, max ${MAX_STRING_BYTES}`);
        return value;
    }
    if (typeof value === 'number') {
        if (!Number.isSafeInteger(value) || value < 0) throw new InvalidAttributeError(name, `${value} is not a non-negative safe integer`);
        return BigInt(value);
    }
    if (typeof value === 'bigint') {
        if (value < 0n || value > MAX_U64) throw new InvalidAttributeError(name, `${value} is outside the u64 range`);
        return value;
    }
    if (value instanceof Date) {
        if (Number.isNaN(value.getTime())) throw new InvalidAttributeError(name, 'invalid date');
        return { type: 'date-time', timestamp: value.toISOString() };
    }
    if (isTimestampAttribute(value)) {
        const ms = Date.parse(value.timestamp);
        if (Number.isNaN(ms)) throw new InvalidAttributeError(name, `invalid timestamp ${value.timestamp}`);
        return { type: 'date-time', timestamp: new Date(ms).toISOString() };
    }
    throw new InvalidAttributeError(name, `unsupported value ${String(value)}`);
}

/** Normalises a whole attribute map. Attribute names must be non-empty. */
export function normalizeAttributes(values: Record<string, AttributeInput>): AttributeValues {
    const out: AttributeValues = {};
    for (const [name, value] of Object.entries(values)) {
        if (!name) throw new InvalidAttributeError(name, 'empty attribute name');
        out[name] = normalizeAttribute(name, value);
    }
    return out;
}

/** JSON encoding that keeps u64 integers exact (bigints become bare JSON numbers). */
export function attributesToJson(values: AttributeValues): string {
    const entries = Object.entries(values).map(
        ([k, v]) => `${JSON.stringify(k)}:${typeof v === 'bigint' ? v.toString() : JSON.stringify(v)}`
    );
    return `{${entries.join(',')}}`;
}

/** Inverse of {@link attributesToJson} for values stored as JSON with integers as strings or numbers. */
export function attributesFromStored(stored: Record<string, string | number | TimestampAttribute | { $u64: string }>): AttributeValues {
    const out: AttributeValues = {};
    for (const [k, v] of Object.entries(stored)) {
        if (typeof v === 'object' && v !== null && '$u64' in v) out[k] = BigInt(v.$u64);
        else out[k] = normalizeAttribute(k, v as AttributeInput);
    }
    return out;
}

/** Storable JSON form of attribute values: integers as `{ $u64: "123" }` so they survive JSON.parse. */
export function attributesToStored(values: AttributeValues): Record<string, string | TimestampAttribute | { $u64: string }> {
    const out: Record<string, string | TimestampAttribute | { $u64: string }> = {};
    for (const [k, v] of Object.entries(values)) out[k] = typeof v === 'bigint' ? { $u64: v.toString() } : v;
    return out;
}
