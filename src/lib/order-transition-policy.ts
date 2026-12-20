export const ADMIN_FULFILLMENT_TARGETS = [
  'PROCESSING',
  'SHIPPED',
  'DELIVERED',
] as const;

export type AdminFulfillmentTarget =
  (typeof ADMIN_FULFILLMENT_TARGETS)[number];

export const ADMIN_FULFILLMENT_TRANSITIONS: Record<
  string,
  readonly AdminFulfillmentTarget[]
> = {
  PENDING: ['PROCESSING'],
  CONFIRMED: ['PROCESSING'],
  PROCESSING: ['SHIPPED'],
  SHIPPED: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
  REFUNDED: [],
  FAILED: [],
};

export type AdminFulfillmentDecision =
  | { ok: true }
  | { ok: false; reason: string };

/**
 * Admin server actions may only move physical fulfillment forward. Payment
 * state, cancellation, refunds and failed states have dedicated services and
 * cannot be changed through this generic action.
 */
export function validateAdminFulfillmentTransition(
  order: { status: string; paymentStatus: string; paymentMethod?: string | null },
  nextStatus: string
): AdminFulfillmentDecision {
  if (
    !ADMIN_FULFILLMENT_TARGETS.includes(
      nextStatus as AdminFulfillmentTarget
    )
  ) {
    return { ok: false, reason: 'TARGET_NOT_FULFILLMENT_STATUS' };
  }

  // Paid orders can always move through fulfillment. Explicitly labeled demo
  // orders (paymentMethod = 'demo', paymentStatus = 'PENDING') are the only
  // unpaid orders allowed to move, so a demonstration order can be tracked to
  // delivery without ever pretending it was paid.
  const isPaid = ['PAID', 'PARTIALLY_REFUNDED'].includes(order.paymentStatus);
  const isDemoOrder =
    order.paymentMethod === 'demo' && order.paymentStatus === 'PENDING';
  if (!isPaid && !isDemoOrder) {
    return { ok: false, reason: 'ORDER_NOT_PAID' };
  }

  if (['CANCELLED', 'REFUNDED', 'FAILED'].includes(order.status)) {
    return { ok: false, reason: 'ORDER_CLOSED' };
  }

  const allowed = ADMIN_FULFILLMENT_TRANSITIONS[order.status] ?? [];
  if (!allowed.includes(nextStatus as AdminFulfillmentTarget)) {
    return { ok: false, reason: 'INVALID_FULFILLMENT_TRANSITION' };
  }

  return { ok: true };
}
