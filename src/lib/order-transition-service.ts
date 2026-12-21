import {
  validateAdminFulfillmentTransition,
} from './order-transition-policy';

export type AdminFulfillmentTransitionInput = {
  orderNumber: string;
  nextStatus: string;
  actorUserId: string;
  actorRole: string;
  reason?: string;
  now?: Date;
};

export type AdminFulfillmentTransitionResult =
  | { ok: true; order: any }
  | {
      ok: false;
      code: 'not_found' | 'invalid_status' | 'not_paid' | 'closed' | 'conflict';
      message: string;
    };

export async function applyAdminFulfillmentTransition(
  tx: any,
  input: AdminFulfillmentTransitionInput
): Promise<AdminFulfillmentTransitionResult> {
  const existing = await tx.order.findUnique({
    where: { orderNumber: input.orderNumber },
  });

  if (!existing) {
    return {
      ok: false,
      code: 'not_found',
      message: 'Order not found',
    };
  }

  const decision = validateAdminFulfillmentTransition(
    existing,
    input.nextStatus
  );
  if (!decision.ok) {
    if (decision.reason === 'TARGET_NOT_FULFILLMENT_STATUS') {
      return {
        ok: false,
        code: 'invalid_status',
        message: 'This status cannot be changed from the fulfillment action.',
      };
    }
    if (decision.reason === 'ORDER_NOT_PAID') {
      return {
        ok: false,
        code: 'not_paid',
        message: 'Only paid orders can move through fulfillment.',
      };
    }
    if (decision.reason === 'ORDER_CLOSED') {
      return {
        ok: false,
        code: 'closed',
        message: 'Closed orders cannot be changed.',
      };
    }
    return {
      ok: false,
      code: 'conflict',
      message: 'This fulfillment transition is not allowed.',
    };
  }

  const now = input.now ?? new Date();
  const updated = await tx.order.updateMany({
    where: {
      id: existing.id,
      status: existing.status,
      paymentStatus: existing.paymentStatus,
    },
    data: { status: input.nextStatus },
  });

  if (updated.count !== 1) {
    return {
      ok: false,
      code: 'conflict',
      message: 'Order status changed. Reload and try again.',
    };
  }

  // Once a physical order ships or is delivered, its stock reservation is
  // consumed rather than left active. Paid orders already consume reservations
  // at payment confirmation; unpaid demo orders have no payment step, so this
  // is where their reservation is finalized. Stock was already decremented at
  // checkout, so this status change does not touch stock quantities.
  if (input.nextStatus === 'SHIPPED' || input.nextStatus === 'DELIVERED') {
    await tx.inventoryReservation.updateMany({
      where: { orderId: existing.id, status: 'RESERVED' },
      data: { status: 'CONSUMED', consumedAt: now },
    });
  }

  await tx.orderTransition.create({
    data: {
      orderId: existing.id,
      actorType: 'user',
      actorUserId: input.actorUserId,
      actorRole: input.actorRole,
      source: 'admin',
      action: 'FULFILLMENT_STATUS_UPDATED',
      reason: (input.reason || 'admin_fulfillment_update').slice(0, 300),
      previousPaymentStatus: existing.paymentStatus,
      newPaymentStatus: existing.paymentStatus,
      previousFulfillmentStatus: existing.status,
      newFulfillmentStatus: input.nextStatus,
      metadata: {
        previousStatus: existing.status,
        newStatus: input.nextStatus,
      },
      createdAt: now,
    },
  });

  return {
    ok: true,
    order: {
      ...existing,
      status: input.nextStatus,
      updatedAt: now,
    },
  };
}
