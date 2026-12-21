import { createHmac, timingSafeEqual } from 'node:crypto';

import { env } from '../../config/env.js';
import { logger } from '../../lib/logger.js';
import { conflict, serviceUnavailable } from '../../utils/errors.js';

/**
 * Razorpay integration (SPEC.md §10, §B12).
 *
 * Deliberately dependency-free: the SDK is a thin wrapper over one REST call, and
 * pulling it in would add a transitive dependency tree for `fetch` plus an
 * `axios` pin. Signature verification is the part that carries security weight, so
 * it is implemented here against `node:crypto` with a constant-time compare.
 *
 * Every entry point is gated on `env.razorpayEnabled`. When the keys are absent —
 * which is the default, and the state of any checkout that has not filled them in
 * — the online path fails loudly with a 409/503 instead of silently producing
 * payments that can never be captured.
 */

const API_BASE = 'https://api.razorpay.com/v1';
const REQUEST_TIMEOUT_MS = 10_000;

export interface RazorpayOrder {
  id: string;
  amount: number;
  currency: string;
  receipt: string;
  keyId: string;
}

function credentials(): { keyId: string; keySecret: string } {
  const { RAZORPAY_KEY_ID: keyId, RAZORPAY_KEY_SECRET: keySecret } = env;
  if (!keyId || !keySecret) {
    throw serviceUnavailable(
      'Online payments are not configured. Add RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET to lib-backend/.env.',
    );
  }
  return { keyId, keySecret };
}

/**
 * Creates a gateway order for `amountInPaise` (Razorpay works in the smallest
 * currency unit, so ₹10.50 is 1050).
 */
export async function createRazorpayOrder(args: {
  amountInPaise: number;
  receipt: string;
  note?: Record<string, string>;
  contact?: { name?: string; email?: string; phone?: string };
}): Promise<RazorpayOrder> {
  const { keyId, keySecret } = credentials();

  if (!Number.isInteger(args.amountInPaise) || args.amountInPaise <= 0) {
    throw conflict('Online payments need a whole number of paise greater than zero');
  }

  const basicAuth = Buffer.from(`${keyId}:${keySecret}`).toString('base64');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  let response: Response;
  try {
    response = await fetch(`${API_BASE}/orders`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${basicAuth}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        amount: args.amountInPaise,
        currency: 'INR',
        receipt: args.receipt,
        ...(args.note ? { notes: args.note } : {}),
      }),
      signal: controller.signal,
    });
  } catch (error) {
    // Never let a gateway outage surface as a 500 with an opaque message.
    logger.warn('Razorpay order request failed', { reason: (error as Error).message });
    throw serviceUnavailable('Could not reach the payment gateway, try again');
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    const body = await response.text().catch(() => '');
    logger.warn('Razorpay rejected the order', { status: response.status, body: body.slice(0, 500) });
    throw serviceUnavailable(`Payment gateway error (${response.status})`);
  }

  const order = (await response.json()) as { id: string; amount: number; currency: string; receipt: string };

  return {
    id: order.id,
    amount: order.amount,
    currency: order.currency,
    receipt: order.receipt,
    // The browser checkout needs the public key id; the secret never leaves here.
    keyId,
  };
}

/**
 * Constant-time hex comparison. `timingSafeEqual` throws on length mismatch, so
 * the length check has to come first — and it must not leak *which* half differed,
 * which is why both branches return false identically.
 */
function safeCompareHex(expected: string, received: string): boolean {
  if (expected.length !== received.length) return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(received, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function hmacHex(secret: string, payload: string): string {
  return createHmac('sha256', secret).update(payload).digest('hex');
}

/**
 * Verifies `razorpay_signature` for a checkout handler callback.
 *
 * The payload is `order_id|payment_id`; the frontend supplies all three and this is
 * the only place the secret is used to interpret them (§10 "server-side signature
 * verification").
 */
export function verifyRazorpaySignature(args: { payload: string; signature: string }): boolean {
  const { RAZORPAY_KEY_SECRET: keySecret } = env;
  if (!keySecret) return false;
  return safeCompareHex(hmacHex(keySecret, args.payload), args.signature.trim().toLowerCase());
}

/** Verifies a webhook against the raw body bytes, not a re-serialised object. */
export function verifyWebhookSignature(rawBody: Buffer, signature: string, secret: string): boolean {
  if (!rawBody || !signature) return false;
  return safeCompareHex(hmacHex(secret, rawBody.toString('utf8')), signature.trim().toLowerCase());
}

/**
 * Public config handed to the frontend so it can open the checkout.
 * `enabled: false` lets the UI hide the online option rather than show one that
 * throws on submit.
 */
export function razorpayPublicConfig() {
  return {
    enabled: env.razorpayEnabled,
    keyId: env.RAZORPAY_KEY_ID ?? null,
  };
}
