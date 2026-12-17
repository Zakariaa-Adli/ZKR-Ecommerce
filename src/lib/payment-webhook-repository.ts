import type prismaClient from './prisma';
import { releaseUnpaidOrderInTransaction } from './order-recovery-core';
import { confirmPaidInTransaction } from './payment-confirm-core';
import type {
  ConfirmPaidResult,
  PaymentWebhookRepository,
  ReleaseExpiredResult,
  WebhookAttemptRecord,
  WebhookEventRecord,
  WebhookEventStatusValue,
} from './payment-webhook';

type PrismaLike = typeof prismaClient;

function getDefaultClient(): PrismaLike {
  const loaded = require('./prisma') as { default?: PrismaLike };
  if (!loaded.default) throw new Error('PRISMA_CLIENT_UNAVAILABLE');
  return loaded.default;
}

function toEventRecord(event: any): WebhookEventRecord {
  return {
    id: event.id,
    provider: event.provider,
    eventId: event.eventId,
    type: event.type,
    eventCreatedAt: event.eventCreatedAt,
    status: event.status as WebhookEventStatusValue,
    attempts: event.attempts,
    nextAttemptAt: event.nextAttemptAt ?? null,
    leaseExpiresAt: event.leaseExpiresAt ?? null,
    lastError: event.lastError ?? null,
    processedAt: event.processedAt ?? null,
  };
}

function toWebhookAttempt(attempt: any): WebhookAttemptRecord {
  const order = attempt.order;
  return {
    id: attempt.id,
    orderId: attempt.orderId,
    userId: attempt.userId,
    status: attempt.status,
    stripeSessionId: attempt.stripeSessionId ?? null,
    stripePaymentIntentId: attempt.stripePaymentIntentId ?? null,
    needsReview: Boolean(attempt.needsReview),
    needReviewReason: attempt.needsReviewReason ?? null,
    amountMinor: attempt.amountMinor,
    currency: attempt.currency,
    order: {
      id: order.id,
      orderNumber: order.orderNumber,
      userId: order.userId,
      status: order.status,
      paymentStatus: order.paymentStatus,
      currency: order.currency,
      total: order.total?.toString ? order.total.toString() : String(order.total),
      shippingAddress: order.shippingAddress,
      paymentMethod: order.paymentMethod,
      items: (order.items ?? []).map((item: any) => ({
        productId: item.productId,
        variantId: item.variantId ?? null,
        quantity: item.quantity,
      })),
      needsReview: Boolean(order.needsReview),
      needsReviewReason: order.needsReviewReason ?? null,
      amountRefundedMinor: order.amountRefundedMinor ?? 0,
      userEmail: order.user?.email ?? null,
    },
  };
}

const ATTEMPT_INCLUDE = {
  order: {
    include: {
      items: true,
      user: { select: { email: true } },
    },
  },
} as const;

export function createPrismaPaymentWebhookRepository(
  client: PrismaLike = getDefaultClient()
): PaymentWebhookRepository {
  return {
    async recordEvent(input) {
      try {
        const event = await client.webhookEvent.create({
          data: {
            provider: input.provider,
            eventId: input.eventId,
            type: input.type,
            eventCreatedAt: input.eventCreatedAt,
            payload: input.payload as any,
            status: 'RECEIVED',
          },
        });
        return { event: toEventRecord(event), created: true };
      } catch (error: any) {
        if (error?.code !== 'P2002') throw error;
        const event = await client.webhookEvent.findUniqueOrThrow({
          where: {
            provider_eventId: {
              provider: input.provider,
              eventId: input.eventId,
            },
          },
        });
        return { event: toEventRecord(event), created: false };
      }
    },

    async claimEvent(input) {
      const updated = await client.webhookEvent.updateMany({
        where: {
          provider: input.provider,
          eventId: input.eventId,
          OR: [
            {
              status: { in: ['RECEIVED', 'FAILED'] },
              OR: [
                { nextAttemptAt: null },
                { nextAttemptAt: { lte: input.now } },
              ],
            },
            {
              status: 'PROCESSING',
              leaseExpiresAt: { lte: input.now },
            },
          ],
        },
        data: {
          status: 'PROCESSING',
          attempts: { increment: 1 },
          leaseExpiresAt: new Date(input.now.getTime() + input.leaseMs),
          processedAt: null,
        },
      });
      if (updated.count !== 1) return null;
      const event = await client.webhookEvent.findUniqueOrThrow({
        where: {
          provider_eventId: {
            provider: input.provider,
            eventId: input.eventId,
          },
        },
      });
      return toEventRecord(event);
    },

    async findAttemptBySessionId(sessionId) {
      const attempt = await client.paymentAttempt.findUnique({
        where: { stripeSessionId: sessionId },
        include: ATTEMPT_INCLUDE,
      });
      return attempt ? toWebhookAttempt(attempt) : null;
    },

    async findAttemptById(attemptId) {
      const attempt = await client.paymentAttempt.findUnique({
        where: { id: attemptId },
        include: ATTEMPT_INCLUDE,
      });
      return attempt ? toWebhookAttempt(attempt) : null;
    },

    async markEventProcessed(eventId, now) {
      await client.webhookEvent.updateMany({
        where: { eventId },
        data: {
          status: 'PROCESSED',
          processedAt: now,
          leaseExpiresAt: null,
          lastError: null,
        },
      });
    },

    async markEventIgnored(eventId, reason, now) {
      await client.webhookEvent.updateMany({
        where: { eventId },
        data: {
          status: 'IGNORED',
          processedAt: now,
          leaseExpiresAt: null,
          lastError: reason.slice(0, 300),
        },
      });
    },

    async markEventNeedsReview(input) {
      await client.$transaction(async (tx: any) => {
        await tx.webhookEvent.updateMany({
          where: { eventId: input.eventId },
          data: {
            status: 'NEEDS_REVIEW',
            processedAt: input.now,
            leaseExpiresAt: null,
            lastError: input.reason.slice(0, 300),
          },
        });
        if (input.attemptId) {
          await tx.paymentAttempt.updateMany({
            where: { id: input.attemptId },
            data: {
              needsReview: true,
              needsReviewReason: input.reason.slice(0, 300),
              lastError: JSON.stringify(input.diagnostics).slice(0, 300),
            },
          });
        }
        if (input.refundId) {
          await tx.refund.updateMany({
            where: {
              id: input.refundId,
              status: { in: ['PENDING', 'FAILED', 'CANCELED'] },
            },
            data: {
              failureReason: `NEEDS_REVIEW:${input.reason}`.slice(0, 300),
            },
          });
        }
        if (input.orderId) {
          const order = await tx.order.findUnique({
            where: { id: input.orderId },
            select: { status: true, paymentStatus: true },
          });
          if (order) {
            await tx.order.updateMany({
              where: { id: input.orderId },
              data: {
                needsReview: true,
                needsReviewReason: input.reason.slice(0, 300),
              },
            });
            await tx.orderTransition.create({
              data: {
                orderId: input.orderId,
                actorType: 'stripe',
                source: 'webhook',
                action: 'PAYMENT_VERIFICATION_REVIEW',
                reason: input.reason.slice(0, 300),
                previousPaymentStatus: order.paymentStatus,
                newPaymentStatus: order.paymentStatus,
                previousFulfillmentStatus: order.status,
                newFulfillmentStatus: order.status,
                metadata: {
                  eventId: input.eventId,
                  reason: input.reason.slice(0, 300),
                  attemptId: input.attemptId ?? null,
                  refundId: input.refundId ?? null,
                  diagnostics: input.diagnostics,
                },
                createdAt: input.now,
              },
            });
          }
        }
      });
    },

    async markEventRetry(input) {
      return client.$transaction(async (tx: any) => {
        const event = await tx.webhookEvent.findFirst({
          where: { eventId: input.eventId },
        });
        if (!event) return 'FAILED' as const;
        if (event.attempts >= input.maxAttempts) {
          await tx.webhookEvent.updateMany({
            where: { eventId: input.eventId },
            data: {
              status: 'DEAD_LETTER',
              leaseExpiresAt: null,
              lastError: input.error.slice(0, 300),
            },
          });
          return 'DEAD_LETTER' as const;
        }
        const delay = Math.min(
          60 * 60 * 1000,
          input.baseDelayMs * 2 ** Math.max(0, event.attempts - 1)
        );
        await tx.webhookEvent.updateMany({
          where: { eventId: input.eventId },
          data: {
            status: 'FAILED',
            leaseExpiresAt: null,
            nextAttemptAt: new Date(input.now.getTime() + delay),
            lastError: input.error.slice(0, 300),
          },
        });
        return 'FAILED' as const;
      });
    },

    async confirmPaid(input): Promise<ConfirmPaidResult> {
      return client.$transaction(async (tx: any) =>
        confirmPaidInTransaction(tx, {
          eventId: input.eventId,
          attemptId: input.attemptId,
          orderId: input.orderId,
          sessionId: input.sessionId,
          paymentIntentId: input.paymentIntentId,
          source: 'webhook',
          reason: 'verified_stripe_session',
          now: input.now,
        })
      );
    },

    async releaseExpired(input): Promise<ReleaseExpiredResult> {
      return client.$transaction(async (tx: any) => {
        const order = await tx.order.findUnique({
          where: { orderNumber: input.orderNumber },
        });
        if (!order) {
          await tx.webhookEvent.updateMany({
            where: { eventId: input.eventId },
            data: {
              status: 'IGNORED',
              processedAt: input.now,
              leaseExpiresAt: null,
              lastError: 'ORDER_NOT_FOUND',
            },
          });
          return 'not_found';
        }

        if (
          ['PAID', 'PARTIALLY_REFUNDED', 'REFUNDED'].includes(
            order.paymentStatus
          )
        ) {
          await tx.webhookEvent.updateMany({
            where: { eventId: input.eventId },
            data: {
              status: 'IGNORED',
              processedAt: input.now,
              leaseExpiresAt: null,
              lastError: 'ORDER_ALREADY_PAID',
            },
          });
          return 'already_paid';
        }

        if (
          ['FAILED', 'CANCELLED', 'REFUNDED', 'SHIPPED', 'DELIVERED'].includes(
            order.status
          )
        ) {
          await tx.webhookEvent.updateMany({
            where: { eventId: input.eventId },
            data: {
              status: 'IGNORED',
              processedAt: input.now,
              leaseExpiresAt: null,
              lastError: 'ORDER_ALREADY_CLOSED',
            },
          });
          return 'already_closed';
        }

        const released = await releaseUnpaidOrderInTransaction(
          tx,
          input.orderNumber,
          {
            attemptStatus: input.attemptStatus,
            failureCode: input.failureCode,
          }
        );
        if (!released) {
          await tx.webhookEvent.updateMany({
            where: { eventId: input.eventId },
            data: {
              status: 'IGNORED',
              processedAt: input.now,
              leaseExpiresAt: null,
              lastError: 'ORDER_NOT_RELEASEABLE',
            },
          });
          return 'already_closed';
        }

        await tx.webhookEvent.updateMany({
          where: { eventId: input.eventId },
          data: {
            status: 'PROCESSED',
            processedAt: input.now,
            leaseExpiresAt: null,
            lastError: null,
          },
        });
        return 'released';
      });
    },
  };
}
