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

const NO_RELEASE_STATUSES = [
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

  return !NO_RELEASE_STATUSES.includes(
    order.status as (typeof NO_RELEASE_STATUSES)[number]
  );
}
