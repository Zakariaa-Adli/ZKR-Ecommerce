import { consumeReservationsInTransaction } from './order-recovery-core';

export type ConfirmPaidInput = {
  eventId?: string | null;
  attemptId: string;
  orderId: string;
  sessionId: string;
  paymentIntentId: string;
  source: 'webhook' | 'reconciliation';
  reason?: string;
  now: Date;
};

export type ConfirmPaidOutcome =
  | 'confirmed'
  | 'already_confirmed'
  | 'conflict';

/**
 * Durable PAID transition shared by verified webhook and reconciliation
 * paths. Every guarded update, reservation consumption, OrderTransition and
 * outbox insert happens in the caller-owned transaction.
 */
export async function confirmPaidInTransaction(
  tx: any,
  input: ConfirmPaidInput
): Promise<ConfirmPaidOutcome> {
  const [order, attempt] = await Promise.all([
    tx.order.findUnique({
      where: { id: input.orderId },
      include: {
        items: true,
        user: { select: { email: true } },
      },
    }),
    tx.paymentAttempt.findUnique({ where: { id: input.attemptId } }),
  ]);

  if (!order || !attempt || attempt.orderId !== order.id) {
    return 'conflict';
  }

  const markEventProcessed = async () => {
    if (!input.eventId) return;
    await tx.webhookEvent.updateMany({
      where: { eventId: input.eventId },
      data: {
        status: 'PROCESSED',
        processedAt: input.now,
        leaseExpiresAt: null,
        lastError: null,
      },
    });
  };

  if (
    order.paymentStatus === 'PAID' &&
    attempt.status === 'PAID' &&
    order.paymentId === input.paymentIntentId &&
    attempt.stripeSessionId === input.sessionId
  ) {
    await markEventProcessed();
    return 'already_confirmed';
  }

  if (
    order.paymentStatus !== 'PENDING' ||
    !['PENDING', 'CONFIRMED', 'PROCESSING'].includes(order.status) ||
    (order.amountRefundedMinor ?? 0) > 0
  ) {
    return 'conflict';
  }

  const previousOrderStatus = order.status;
  const attemptUpdated = await tx.paymentAttempt.updateMany({
    where: {
      id: attempt.id,
      status: { in: ['CREATING', 'OPEN'] },
      OR: [
        { stripeSessionId: null },
        { stripeSessionId: input.sessionId },
      ],
    },
    data: {
      status: 'PAID',
      activeSlot: null,
      stripeSessionId: input.sessionId,
      stripePaymentIntentId: input.paymentIntentId,
      failureCode: null,
      lastError: null,
      lastSyncedAt: input.now,
    },
  });
  if (attemptUpdated.count !== 1) return 'conflict';

  const orderUpdated = await tx.order.updateMany({
    where: {
      id: order.id,
      paymentStatus: 'PENDING',
      status: { in: ['PENDING', 'CONFIRMED', 'PROCESSING'] },
    },
    data: {
      paymentStatus: 'PAID',
      status: 'CONFIRMED',
      paymentId: input.paymentIntentId,
      paidAt: input.now,
      needsReview: false,
      needsReviewReason: null,
    },
  });
  if (orderUpdated.count !== 1) {
    throw new Error('ORDER_PAID_TRANSITION_CONFLICT');
  }

  await consumeReservationsInTransaction(tx, order.id);

  await tx.orderTransition.create({
    data: {
      orderId: order.id,
      actorType: 'stripe',
      source: input.source,
      action: 'PAYMENT_CONFIRMED',
      reason: input.reason ?? 'verified_stripe_session',
      previousPaymentStatus: 'PENDING',
      newPaymentStatus: 'PAID',
      previousFulfillmentStatus: previousOrderStatus,
      newFulfillmentStatus: 'CONFIRMED',
      metadata: {
        eventId: input.eventId ?? null,
        attemptId: input.attemptId,
        sessionId: input.sessionId,
      },
    },
  });

  await tx.outboxMessage.upsert({
    where: { dedupeKey: `order-confirmed:${order.id}` },
    create: {
      orderId: order.id,
      type: 'ORDER_CONFIRMED',
      dedupeKey: `order-confirmed:${order.id}`,
      recipientEmail: order.user?.email ?? null,
      payload: {
        orderNumber: order.orderNumber,
        total: order.total?.toString
          ? order.total.toString()
          : String(order.total),
        currency: order.currency,
      },
      status: 'PENDING',
    },
    update: {},
  });

  await markEventProcessed();
  return 'confirmed';
}
