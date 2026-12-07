// Minimal HTTP client for an x402 facilitator (/supported, /verify, /settle),
// wire-compatible with @x402/core's HTTPFacilitatorClient. Every failure mode
// (network, timeout, non-JSON, unexpected shape) surfaces as
// FacilitatorUnavailableError so callers can fail closed.

import type { Network, PaymentPayload, PaymentRequirements, SettleResponse, SupportedResponse, VerifyResponse } from '@x402/core/types';
import { FacilitatorUnavailableError } from './errors.ts';

export interface FacilitatorClientOptions {
  url: string;
  /** Sent as `Authorization: Bearer <apiKey>` on /verify and /settle. */
  apiKey?: string;
  fetch?: typeof fetch;
  verifyTimeoutMs?: number;
  /** Settlement waits for finalization (~10 s on Concordium), so this is generous. */
  settleTimeoutMs?: number;
  supportedTimeoutMs?: number;
  /** How long a /supported answer is reused. */
  supportedTtlMs?: number;
}

const toJson = (value: unknown) => JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));

export class FacilitatorClient {
  private readonly url: string;
  private readonly fetchImpl: typeof fetch;
  private supportedCache?: { at: number; value: Promise<SupportedResponse> };

  constructor(private readonly options: FacilitatorClientOptions) {
    this.url = options.url.replace(/\/+$/, '');
    this.fetchImpl = options.fetch ?? fetch;
  }

  /** Cached, single-flight /supported. A failed lookup is not cached. */
  supported(): Promise<SupportedResponse> {
    const ttl = this.options.supportedTtlMs ?? 300_000;
    const cached = this.supportedCache;
    if (cached && Date.now() - cached.at < ttl) return cached.value;
    const value = this.call<SupportedResponse>('supported', 'GET', '/supported', undefined, this.options.supportedTimeoutMs ?? 10_000);
    this.supportedCache = { at: Date.now(), value };
    value.catch(() => {
      if (this.supportedCache?.value === value) this.supportedCache = undefined;
    });
    return value;
  }

  /** Fee payer the facilitator announces for `exact` on `network`. */
  async feePayer(network: Network): Promise<string> {
    const supported = await this.supported();
    const kind = supported.kinds?.find((k) => k.x402Version === 2 && k.scheme === 'exact' && k.network === network);
    const feePayer = kind?.extra?.feePayer;
    if (typeof feePayer !== 'string' || feePayer.length === 0) {
      throw new FacilitatorUnavailableError('supported', `no exact/${network} fee payer announced`);
    }
    return feePayer;
  }

  async verify(paymentPayload: PaymentPayload, paymentRequirements: PaymentRequirements): Promise<VerifyResponse> {
    const res = await this.call<VerifyResponse>(
      'verify',
      'POST',
      '/verify',
      { x402Version: paymentPayload.x402Version, paymentPayload, paymentRequirements },
      this.options.verifyTimeoutMs ?? 15_000,
      true,
    );
    if (typeof res?.isValid !== 'boolean') throw new FacilitatorUnavailableError('verify', 'response has no isValid');
    return res;
  }

  async settle(paymentPayload: PaymentPayload, paymentRequirements: PaymentRequirements): Promise<SettleResponse> {
    const res = await this.call<SettleResponse>(
      'settle',
      'POST',
      '/settle',
      { x402Version: paymentPayload.x402Version, paymentPayload, paymentRequirements },
      this.options.settleTimeoutMs ?? 120_000,
      true,
    );
    if (typeof res?.success !== 'boolean') throw new FacilitatorUnavailableError('settle', 'response has no success');
    return res;
  }

  private async call<T>(
    op: 'supported' | 'verify' | 'settle',
    method: 'GET' | 'POST',
    path: string,
    body: unknown,
    timeoutMs: number,
    authenticated = false,
  ): Promise<T> {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (authenticated && this.options.apiKey) headers.authorization = `Bearer ${this.options.apiKey}`;

    const signal = AbortSignal.timeout(timeoutMs);
    let response: Response;
    let text: string;
    try {
      response = await this.fetchImpl(`${this.url}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : toJson(body),
        signal,
      });
      text = await response.text();
    } catch (error) {
      const timedOut = signal.aborted;
      throw new FacilitatorUnavailableError(op, timedOut ? `timed out after ${timeoutMs}ms` : (error as Error).message, timedOut);
    }

    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      throw new FacilitatorUnavailableError(op, `non-JSON response (${response.status})`);
    }
    // A 5xx that still carries a well-formed verify/settle verdict is a verdict, not an outage.
    const isVerdict =
      typeof data === 'object' && data !== null && ('isValid' in data || 'success' in data) && op !== 'supported';
    if (!response.ok && !isVerdict) {
      throw new FacilitatorUnavailableError(op, `HTTP ${response.status}: ${text.slice(0, 200)}`);
    }
    return data as T;
  }
}
