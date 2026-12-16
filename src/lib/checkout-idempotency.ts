import type { LineInput } from './order-policy';
import type {
  CheckoutAttemptRecord,
  CheckoutOrderRecord,
  StripeCheckoutSession,
} from './checkout-types';

export const CHECKOUT_IDEMPOTENCY_KEY_MIN_LENGTH = 16;
export const CHECKOUT_IDEMPOTENCY_KEY_MAX_LENGTH = 128;
export const CHECKOUT_SESSION_TTL_MS = 60 * 60 * 1000; // 60 minutes
export const STRIPE_IDEMPOTENCY_RETENTION_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_CHECKOUT_CURRENCY = 'USD';
export const SESSION_LOOKUP_LEAD_MS = 60 * 1000;
export const SESSION_LOOKUP_TRAILING_GRACE_MS = 15 * 60 * 1000;

const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_-]+$/;
const CURRENCY_PATTERN = /^[A-Z]{3}$/;

/**
 * Client checkout keys are high-entropy UUID-like strings. The server only
 * accepts a bounded, URL-safe format and scopes every lookup by userId.
 */
export function isValidCheckoutIdempotencyKey(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= CHECKOUT_IDEMPOTENCY_KEY_MIN_LENGTH &&
    value.length <= CHECKOUT_IDEMPOTENCY_KEY_MAX_LENGTH &&
    IDEMPOTENCY_KEY_PATTERN.test(value)
  );
}

export function generateCheckoutIdempotencyKey(): string {
  return globalThis.crypto.randomUUID();
}

export function checkoutCartFingerprint(
  items: Array<{ productId?: unknown; variantId?: unknown; quantity?: unknown }>
): string {
  const lines = items
    .filter((item) => item && typeof item === 'object')
    .map((item) => ({
      productId: String(item.productId ?? ''),
      variantId:
        typeof item.variantId === 'string' && item.variantId
          ? item.variantId
          : null,
      quantity: Number(item.quantity ?? 0),
    }))
    .sort((a, b) => {
      const productOrder = a.productId.localeCompare(b.productId);
      if (productOrder !== 0) return productOrder;
      return String(a.variantId ?? '').localeCompare(String(b.variantId ?? ''));
    });

  return stableStringify(lines);
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }

  if (Array.isArray(value)) {
    return `[${value.map((entry) => stableStringify(entry)).join(',')}]`;
  }

  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();

  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
    .join(',')}}`;
}

export function canonicalizeCheckoutIntent(input: {
  items: LineInput[];
  shippingAddress: Record<string, unknown>;
  paymentMethod: string;
}): string {
  const items = [...input.items]
    .map((item) => ({
      productId: item.productId,
      variantId: item.variantId ?? null,
      quantity: item.quantity,
    }))
    .sort((a, b) => {
      const productOrder = a.productId.localeCompare(b.productId);
      if (productOrder !== 0) return productOrder;
      return String(a.variantId ?? '').localeCompare(String(b.variantId ?? ''));
    });

  return stableStringify({
    items,
    shippingAddress: input.shippingAddress,
    paymentMethod: input.paymentMethod,
  });
}

export function canonicalizeStoredCheckoutOrder(
  order: CheckoutOrderRecord
): string {
  const items = [...order.items]
    .map((item) => ({
      productId: item.productId,
      variantId: item.variantId ?? null,
      quantity: item.quantity,
    }))
    .sort((a, b) => {
      const productOrder = a.productId.localeCompare(b.productId);
      if (productOrder !== 0) return productOrder;
      return String(a.variantId ?? '').localeCompare(String(b.variantId ?? ''));
    });

  return stableStringify({
    items,
    shippingAddress: order.shippingAddress,
    paymentMethod: order.paymentMethod,
  });
}

export function hasCheckoutPayloadConflict(
  attempt: CheckoutAttemptRecord,
  intent: {
    items: LineInput[];
    shippingAddress: Record<string, unknown>;
    paymentMethod: string;
  }
): boolean {
  return (
    canonicalizeCheckoutIntent(intent) !==
    canonicalizeStoredCheckoutOrder(attempt.order)
  );
}

/**
 * Converts a decimal money value to integer minor units without floating-point
 * rounding drift. Only non-negative values with up to 2 meaningful decimals
 * are accepted; a third decimal digit rounds half away from zero.
 */
export function moneyToMinorUnits(value: unknown): number | null {
  let raw: string;

  if (typeof value === 'string') {
    raw = value.trim();
  } else if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    raw = String(value).trim();
  } else if (
    value &&
    typeof value === 'object' &&
    typeof (value as { toString?: unknown }).toString === 'function'
  ) {
    raw = String(value).trim();
  } else {
    return null;
  }

  const match = /^(\d+)(?:\.(\d+))?$/.exec(raw);
  if (!match) return null;

  const whole = Number(match[1]);
  const fraction = (match[2] ?? '').padEnd(3, '0');
  const firstTwo = Number(fraction.slice(0, 2));
  const third = Number(fraction.slice(2, 3) || '0');

  if (!Number.isSafeInteger(whole)) return null;

  const minor = whole * 100 + firstTwo + (third >= 5 ? 1 : 0);
  return Number.isSafeInteger(minor) ? minor : null;
}

export function formatMinorUnits(minor: number): string {
  const safe = Math.max(0, Math.trunc(minor));
  return `${Math.floor(safe / 100)}.${String(safe % 100).padStart(2, '0')}`;
}

export function normalizeCurrency(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toUpperCase();
  return CURRENCY_PATTERN.test(normalized) ? normalized : null;
}

export function areAttemptAndOrderValuesConsistent(
  attempt: CheckoutAttemptRecord
): boolean {
  const orderMinor = moneyToMinorUnits(attempt.order.total);
  const attemptCurrency = normalizeCurrency(attempt.currency);
  const orderCurrency = normalizeCurrency(attempt.order.currency);

  return (
    Number.isInteger(attempt.amountMinor) &&
    attempt.amountMinor > 0 &&
    orderMinor !== null &&
    orderMinor === attempt.amountMinor &&
    attemptCurrency !== null &&
    orderCurrency !== null &&
    attemptCurrency === orderCurrency
  );
}

export function deriveStripeIdempotencyKey(attemptId: string): string {
  return `zkr_checkout_attempt_${attemptId}`;
}

/**
 * Bounded post-retention Session lookup window. It starts one minute before
 * attempt creation. It ends at the earlier of now or the end of Stripe's
 * retention window plus a short trailing grace. The grace covers a Stripe
 * response that started before the 24-hour boundary but completed just after
 * it. The Stripe adapter applies an explicit page cap to this window.
 */
export function getStripeSessionLookupWindow(
  attemptCreatedAt: Date,
  now: Date
): { gte: number; lte: number } {
  const startMs = attemptCreatedAt.getTime() - SESSION_LOOKUP_LEAD_MS;
  const lookupEndMs =
    attemptCreatedAt.getTime() +
    STRIPE_IDEMPOTENCY_RETENTION_MS +
    SESSION_LOOKUP_TRAILING_GRACE_MS;
  const endMs = Math.max(startMs, Math.min(now.getTime(), lookupEndMs));

  return {
    gte: Math.floor(startMs / 1000),
    lte: Math.floor(endMs / 1000),
  };
}

export function isWithinStripeIdempotencyRetention(
  attemptCreatedAt: Date,
  now: Date
): boolean {
  return (
    now.getTime() - attemptCreatedAt.getTime() <
    STRIPE_IDEMPOTENCY_RETENTION_MS
  );
}

function extractCustomerEmail(shippingAddress: unknown): string | null {
  if (!shippingAddress || typeof shippingAddress !== 'object') return null;
  const email = (shippingAddress as Record<string, unknown>).email;
  if (typeof email !== 'string') return null;
  const trimmed = email.trim();
  return trimmed.length > 0 && trimmed.length <= 254 && trimmed.includes('@')
    ? trimmed
    : null;
}

function buildMetadata(
  attempt: CheckoutAttemptRecord,
  order: CheckoutOrderRecord
): Record<string, string> {
  return {
    // Legacy orderId keeps current webhook/success page compatibility. The
    // internal database id is included separately for M3 strict verification.
    orderId: order.orderNumber,
    orderNumber: order.orderNumber,
    orderDbId: order.id,
    attemptId: attempt.id,
  };
}

/**
 * Builds the exact immutable Stripe Checkout Session request. Within-retention
 * retries derive the same parameters from the stored attempt/order so the same
 * Stripe idempotency key replays the original request.
 */
export function buildStripeCheckoutSessionParams(input: {
  attempt: CheckoutAttemptRecord;
  order: CheckoutOrderRecord;
  appUrl: string;
}): Record<string, unknown> {
  const { attempt, order } = input;
  const appUrl = input.appUrl.replace(/\/+$/, '');
  const metadata = buildMetadata(attempt, order);
  const customerEmail = extractCustomerEmail(order.shippingAddress);
  const expiresAt = attempt.expiresAt
    ? Math.floor(attempt.expiresAt.getTime() / 1000)
    : null;

  const params: Record<string, unknown> = {
    payment_method_types: ['card'],
    line_items: [
      {
        price_data: {
          currency: attempt.currency.toLowerCase(),
          product_data: {
            name: `Order ${order.orderNumber}`,
          },
          unit_amount: attempt.amountMinor,
        },
        quantity: 1,
      },
    ],
    mode: 'payment',
    success_url: `${appUrl}/checkout/success?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${appUrl}/checkout/cancel`,
    client_reference_id: order.orderNumber,
    metadata,
    payment_intent_data: { metadata },
  };

  if (customerEmail) params.customer_email = customerEmail;
  if (expiresAt !== null) params.expires_at = expiresAt;

  return params;
}

export function verifyStripeSessionForAttempt(
  session: StripeCheckoutSession | null | undefined,
  attempt: CheckoutAttemptRecord,
  order: CheckoutOrderRecord,
  expectedLivemode?: boolean
): { ok: true } | { ok: false; reason: string } {
  if (!session || typeof session.id !== 'string' || !session.id) {
    return { ok: false, reason: 'SESSION_ID_MISSING' };
  }

  if (
    expectedLivemode !== undefined &&
    session.livemode !== expectedLivemode
  ) {
    return { ok: false, reason: 'SESSION_LIVEMODE_MISMATCH' };
  }

  const metadata = session.metadata ?? null;
  if (!metadata || metadata.attemptId !== attempt.id) {
    return { ok: false, reason: 'SESSION_ATTEMPT_MISMATCH' };
  }

  if (metadata.orderDbId !== order.id) {
    return { ok: false, reason: 'SESSION_ORDER_DB_ID_MISMATCH' };
  }

  if (
    typeof metadata.orderNumber !== 'string' ||
    !metadata.orderNumber ||
    metadata.orderNumber !== order.orderNumber
  ) {
    return { ok: false, reason: 'SESSION_ORDER_MISMATCH' };
  }

  if (
    typeof metadata.orderId !== 'string' ||
    !metadata.orderId ||
    metadata.orderId !== order.orderNumber
  ) {
    return { ok: false, reason: 'SESSION_ORDER_MISMATCH' };
  }

  if (session.client_reference_id !== order.orderNumber) {
    return { ok: false, reason: 'SESSION_ORDER_REFERENCE_MISMATCH' };
  }

  if (
    typeof session.amount_total !== 'number' ||
    session.amount_total !== attempt.amountMinor
  ) {
    return { ok: false, reason: 'SESSION_AMOUNT_MISMATCH' };
  }

  if (
    typeof session.currency !== 'string' ||
    session.currency.toUpperCase() !== attempt.currency.toUpperCase()
  ) {
    return { ok: false, reason: 'SESSION_CURRENCY_MISMATCH' };
  }

  const orderMinor = moneyToMinorUnits(order.total);
  const orderCurrency = normalizeCurrency(order.currency);
  if (
    orderMinor === null ||
    orderMinor !== attempt.amountMinor ||
    orderCurrency === null ||
    orderCurrency !== attempt.currency.toUpperCase()
  ) {
    return { ok: false, reason: 'LOCAL_AMOUNT_CURRENCY_MISMATCH' };
  }

  return { ok: true };
}

export type StripeCreationFailureClass =
  | { kind: 'definitive'; code: string }
  | { kind: 'review'; code: string }
  | { kind: 'uncertain'; code: string };

const DEFINITIVE_CREATE_ERROR_TYPES = new Set([
  'StripeAuthenticationError',
  'StripePermissionError',
  'StripeInvalidRequestError',
]);

/**
 * Classifies a Stripe session creation error. Only authentication, permission
 * and invalid-request errors prove that no Session was created. Timeouts,
 * connection errors, rate limits, 5xx responses and unknown failures stay
 * uncertain and must never release stock.
 */
export function classifyStripeCreationFailure(
  error: unknown
): StripeCreationFailureClass {
  if (!error || typeof error !== 'object') {
    return { kind: 'uncertain', code: 'unknown_error' };
  }

  const record = error as {
    type?: unknown;
    name?: unknown;
    code?: unknown;
    statusCode?: unknown;
  };
  const type =
    typeof record.type === 'string'
      ? record.type
      : typeof record.name === 'string'
        ? record.name
        : '';
  const code = typeof record.code === 'string' ? record.code : '';
  const statusCode =
    typeof record.statusCode === 'number' ? record.statusCode : null;

  if (DEFINITIVE_CREATE_ERROR_TYPES.has(type)) {
    return { kind: 'definitive', code: type };
  }

  if (
    type === 'StripeIdempotencyError' ||
    code === 'idempotency_error' ||
    record.type === 'idempotency_error'
  ) {
    return { kind: 'review', code: 'stripe_idempotency_conflict' };
  }

  if (type === 'StripeRateLimitError' || statusCode === 429) {
    return { kind: 'uncertain', code: 'stripe_rate_limit' };
  }

  if (type === 'StripeConnectionError') {
    return { kind: 'uncertain', code: 'stripe_connection_error' };
  }

  if (type === 'StripeAPIError' || (statusCode !== null && statusCode >= 500)) {
    return { kind: 'uncertain', code: 'stripe_server_error' };
  }

  if (code === 'ETIMEDOUT' || type === 'TimeoutError' || type === 'AbortError') {
    return { kind: 'uncertain', code: 'timeout' };
  }

  return { kind: 'uncertain', code: 'stripe_uncertain_error' };
}

export function sanitizeStripeFailure(error: unknown): {
  code: string;
  lastError: string;
} {
  const classified = classifyStripeCreationFailure(error);
  const record =
    error && typeof error === 'object'
      ? (error as {
          type?: unknown;
          name?: unknown;
          code?: unknown;
          statusCode?: unknown;
        })
      : null;

  const pieces = [classified.code];
  if (record && typeof record.type === 'string' && record.type) {
    pieces.push(record.type);
  }
  if (record && typeof record.code === 'string' && record.code) {
    pieces.push(record.code);
  }
  if (record && typeof record.statusCode === 'number') {
    pieces.push(String(record.statusCode));
  }

  const lastError = [...new Set(pieces)].join(':').slice(0, 300);
  return { code: classified.code, lastError };
}
