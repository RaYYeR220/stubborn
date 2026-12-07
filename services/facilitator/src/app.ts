import { timingSafeEqual } from 'node:crypto';
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { PaymentPayload, PaymentRequirements } from '@x402/core/types';
import type { Facilitator } from './facilitator.ts';
import type { Logger } from './log.ts';

interface FacilitatorRequest {
  paymentPayload: PaymentPayload;
  paymentRequirements: PaymentRequirements;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Shape check only; the scheme performs the real validation. */
export function parseFacilitatorRequest(body: unknown): FacilitatorRequest | string {
  if (!isObject(body)) return 'body must be a JSON object';
  const { paymentPayload, paymentRequirements } = body;
  if (!isObject(paymentPayload)) return 'paymentPayload is required';
  if (!isObject(paymentRequirements)) return 'paymentRequirements is required';
  if (paymentPayload.x402Version !== 2) return 'only x402Version 2 is supported';
  if (!isObject(paymentPayload.accepted) || !isObject(paymentPayload.payload)) {
    return 'paymentPayload.accepted and paymentPayload.payload are required';
  }
  for (const key of ['scheme', 'network', 'amount', 'asset', 'payTo'] as const) {
    if (typeof paymentRequirements[key] !== 'string') return `paymentRequirements.${key} must be a string`;
  }
  if (typeof paymentRequirements.maxTimeoutSeconds !== 'number') return 'paymentRequirements.maxTimeoutSeconds must be a number';
  return { paymentPayload: paymentPayload as PaymentPayload, paymentRequirements: paymentRequirements as PaymentRequirements };
}

function senderOf(payload: PaymentPayload): string | undefined {
  const tx = (payload.payload as { signedTransaction?: { header?: { sender?: unknown } } }).signedTransaction;
  return typeof tx?.header?.sender === 'string' ? tx.header.sender : undefined;
}

function bearerAuth(apiKey: string | undefined): MiddlewareHandler {
  const expected = apiKey ? Buffer.from(`Bearer ${apiKey}`) : undefined;
  return async (c, next) => {
    if (expected) {
      const given = Buffer.from(c.req.header('authorization') ?? '');
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
        return c.json({ error: 'unauthorized' }, 401);
      }
    }
    await next();
  };
}

async function readRequest(c: Context): Promise<FacilitatorRequest | Response> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'invalid_json' }, 400);
  }
  const parsed = parseFacilitatorRequest(body);
  if (typeof parsed === 'string') return c.json({ error: 'invalid_request', message: parsed }, 400);
  return parsed;
}

export function createFacilitatorApp(facilitator: Facilitator, log: Logger): Hono {
  const app = new Hono();
  const { config } = facilitator;
  const limit = bodyLimit({
    maxSize: config.maxBodyBytes,
    onError: (c) => c.json({ error: 'payload_too_large' }, 413),
  });
  const auth = bearerAuth(config.apiKey);

  app.get('/health', (c) => c.json({ status: 'ok', network: config.network, sponsor: facilitator.sponsor }));

  app.get('/supported', (c) => c.json(facilitator.core.getSupported()));

  app.post('/verify', auth, limit, async (c) => {
    const req = await readRequest(c);
    if (req instanceof Response) return req;
    const started = performance.now();
    const fields = {
      payer: senderOf(req.paymentPayload),
      payTo: req.paymentRequirements.payTo,
      amount: req.paymentRequirements.amount,
      asset: req.paymentRequirements.asset,
    };
    try {
      const result = await facilitator.core.verify(req.paymentPayload, req.paymentRequirements);
      log.info('verify', { ...fields, isValid: result.isValid, invalidReason: result.invalidReason, ms: Math.round(performance.now() - started) });
      return c.json(result);
    } catch (error) {
      log.error('verify.error', { ...fields, error, ms: Math.round(performance.now() - started) });
      return c.json({ isValid: false, invalidReason: 'unexpected_verify_error', payer: fields.payer ?? '' }, 500);
    }
  });

  app.post('/settle', auth, limit, async (c) => {
    const req = await readRequest(c);
    if (req instanceof Response) return req;
    const started = performance.now();
    const fields = {
      payer: senderOf(req.paymentPayload),
      payTo: req.paymentRequirements.payTo,
      amount: req.paymentRequirements.amount,
      asset: req.paymentRequirements.asset,
    };
    try {
      const result = await facilitator.settle(req.paymentPayload, req.paymentRequirements);
      log.info('settle', {
        ...fields,
        success: result.success,
        transaction: result.transaction || undefined,
        errorReason: result.errorReason,
        errorMessage: result.errorMessage,
        ms: Math.round(performance.now() - started),
      });
      return c.json(result);
    } catch (error) {
      log.error('settle.error', { ...fields, error, ms: Math.round(performance.now() - started) });
      return c.json(
        { success: false, errorReason: 'unexpected_settle_error', transaction: '', network: req.paymentRequirements.network, payer: fields.payer ?? '' },
        500,
      );
    }
  });

  app.notFound((c) => c.json({ error: 'not_found' }, 404));
  app.onError((error, c) => {
    log.error('http.error', { path: c.req.path, error });
    return c.json({ error: 'internal_error' }, 500);
  });

  return app;
}
