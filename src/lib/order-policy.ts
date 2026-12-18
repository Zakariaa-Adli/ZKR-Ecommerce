/**
 * Order and payment policy.
 *
 * Pure rules used by checkout and the Stripe webhook. Keeping them here makes
 * the money-handling behaviour testable without Stripe or a database.
 */

export const MAX_LINE_QUANTITY = 100;
export const MAX_CART_LINES = 50;

export type LineInput = {
  productId: string;
  variantId?: string | null;
  quantity: number;
};

const CLOSED_ORDER_STATUSES = [
  'CANCELLED',
  'REFUNDED',
  'FAILED',
] as const;

export const NO_RELEASE_ORDER_STATUSES = [
  'CANCELLED',
  'REFUNDED',
  'FAILED',
  'SHIPPED',
  'DELIVERED',
] as const;

export function normalizeQuantity(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isInteger(value)) return null;
  if (value < 1 || value > MAX_LINE_QUANTITY) return null;

  return value;
}

/**
 * Merges duplicate product/variant lines and rejects invalid input. Without
 * merging, two lines for the same product could each pass the stock check
 * while their combined quantity exceeds the stock.
 */
export function mergeLineItems(items: unknown): LineInput[] | null {
  if (!Array.isArray(items) || items.length === 0) return null;
  if (items.length > MAX_CART_LINES) return null;

  const merged = new Map<string, LineInput>();

  for (const raw of items) {
    if (!raw || typeof raw !== 'object') return null;

    const item = raw as Record<string, unknown>;
    const productId = item.productId;
    const variantId =
      typeof item.variantId === 'string' && item.variantId
        ? item.variantId
        : null;
    const quantity = normalizeQuantity(item.quantity);

    if (typeof productId !== 'string' || !productId || quantity === null) {
      return null;
    }

    const key = `${productId}::${variantId ?? ''}`;
    const existing = merged.get(key);
    const total = (existing?.quantity ?? 0) + quantity;

    if (total > MAX_LINE_QUANTITY) return null;

    merged.set(key, {
      productId,
      variantId,
      quantity: total,
    });
  }

  return [...merged.values()];
}

/**
 * The where clause for an atomic stock decrement. The database rejects the
 * update when stock is insufficient, so two concurrent checkouts cannot both
 * succeed and drive stock negative.
 */
export function stockGuardWhere(id: string, quantity: number) {
  return { id, stock: { gte: quantity } };
}

export type CheckoutSessionState = {
  payment_status?: string | null;
  metadata?: { orderId?: string | null } | null;
};

export function isPaidCheckoutSession(
  session: CheckoutSessionState | null | undefined
): boolean {
  return session?.payment_status === 'paid';
}

export function checkoutOrderId(
  session: CheckoutSessionState | null | undefined
): string | null {
  const orderId = session?.metadata?.orderId;

  return typeof orderId === 'string' && orderId ? orderId : null;
}

export function canMarkOrderPaid(order: {
  paymentStatus: string;
  status: string;
}): boolean {
  if (order.paymentStatus !== 'PENDING') return false;

  return !CLOSED_ORDER_STATUSES.includes(
    order.status as (typeof CLOSED_ORDER_STATUSES)[number]
  );
}

export function canReleaseOrderStock(order: {
  paymentStatus: string;
  status: string;
}): boolean {
  if (order.paymentStatus !== 'PENDING') return false;

  return !NO_RELEASE_ORDER_STATUSES.includes(
    order.status as (typeof NO_RELEASE_ORDER_STATUSES)[number]
  );
}

/**
 * The exact conditional update used for guarded stock release. It shares the
 * same status policy as canReleaseOrderStock so read and write guards cannot
 * drift and cannot release SHIPPED or DELIVERED orders.
 */
export function releaseUnpaidOrderWhere(id: string) {
  return {
    id,
    paymentStatus: 'PENDING',
    status: { notIn: [...NO_RELEASE_ORDER_STATUSES] },
  };
}

/**
 * Stripe errors that prove no Checkout Session was created (authentication,
 * permission or invalid request). Only these may trigger automatic stock
 * release. Network, timeout, rate-limit and server errors are uncertain: the
 * request may have reached Stripe, so the order must stay reserved.
 */
const DEFINITIVE_STRIPE_CREATE_ERRORS = new Set([
  'StripeAuthenticationError',
  'StripePermissionError',
  'StripeInvalidRequestError',
]);

export function isDefinitiveStripeCreationFailure(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;

  const type = (error as { type?: unknown }).type;
  return typeof type === 'string' && DEFINITIVE_STRIPE_CREATE_ERRORS.has(type);
}

export type ChargeRefundClassification = 'full' | 'partial' | 'unknown';

/**
 * Classifies a `charge.refunded` event. A partial refund must never be
 * recorded as a full order refund.
 */
export function classifyChargeRefund(
  charge: {
    amount?: unknown;
    amount_refunded?: unknown;
    refunded?: unknown;
  } | null | undefined
): ChargeRefundClassification {
  if (!charge || typeof charge !== 'object') return 'unknown';

  if (charge.refunded === true) return 'full';

  const amount = charge.amount;
  const refundedAmount = charge.amount_refunded;

  if (
    typeof amount === 'number' &&
    typeof refundedAmount === 'number' &&
    amount > 0
  ) {
    if (refundedAmount >= amount) return 'full';
    if (refundedAmount > 0) return 'partial';
  }

  return 'unknown';
}

export type CheckoutSuccessState = 'confirmed' | 'processing' | 'not_confirmed';

export type CheckoutSuccessOrder = {
  orderNumber: string;
  userId: string;
  paymentStatus: string;
  status: string;
};

/**
 * The checkout success page may only show "confirmed" when the database says
 * the viewer's own order is paid. A missing order, another user's order or an
 * unconfirmed payment must never be presented as confirmed.
 */
export function getCheckoutSuccessView(
  viewerId: string | null | undefined,
  order: CheckoutSuccessOrder | null | undefined
): { state: CheckoutSuccessState; orderNumber: string | null } {
  if (!order || !viewerId || order.userId !== viewerId) {
    return { state: 'processing', orderNumber: null };
  }

  const closed = ['CANCELLED', 'REFUNDED', 'FAILED'];

  if (
    (order.paymentStatus === 'PAID' ||
      order.paymentStatus === 'PARTIALLY_REFUNDED') &&
    !closed.includes(order.status)
  ) {
    return { state: 'confirmed', orderNumber: order.orderNumber };
  }

  if (
    closed.includes(order.status) ||
    order.paymentStatus === 'REFUNDED' ||
    order.paymentStatus === 'FAILED'
  ) {
    return { state: 'not_confirmed', orderNumber: order.orderNumber };
  }

  return { state: 'processing', orderNumber: order.orderNumber };
}
