import type prismaClient from './prisma';
import {
  confirmPaidInTransaction,
} from './payment-confirm-core';
import {
  releaseUnpaidOrderInTransaction,
} from './order-recovery-core';
import type {
  ReconciliationAttempt,
  ReconciliationRepository,
} from './reconciliation';
import type { RefundRecord } from './refund-service';

type PrismaLike = typeof prismaClient;

function getDefaultClient(): PrismaLike {
  const loaded = require('./prisma') as { default?: PrismaLike };
  if (!loaded.default) throw new Error('PRISMA_CLIENT_UNAVAILABLE');
  return loaded.default;
}

function toAttemptRecord(attempt: any): ReconciliationAttempt {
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
    expiresAt: attempt.expiresAt ?? null,
    createdAt: attempt.createdAt,
    updatedAt: attempt.updatedAt,
    order: {
      id: order.id,
      orderNumber: order.orderNumber,
      userId: order.userId,
      status: order.status,
      paymentStatus: order.paymentStatus,
      currency: order.currency,
      total: order.total?.toString
        ? order.total.toString()
        : String(order.total),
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

function toRefundRecord(row: any): RefundRecord {
  return {
    id: row.id,
    orderId: row.orderId,
    orderNumber: row.order?.orderNumber ?? '',
    paymentAttemptId: row.paymentAttemptId ?? null,
    paymentIntentId: row.paymentIntentId,
    stripeRefundId: row.stripeRefundId ?? null,
    stripeChargeId: row.stripeChargeId ?? null,
    amountMinor: row.amountMinor,
    currency: row.currency,
    status: row.status,
    idempotencyKey: row.idempotencyKey ?? null,
    reason: row.reason ?? null,
    failureReason: row.failureReason ?? null,
  };
}

async function holdsLease(
  tx: any,
  lease: { runId: string; owner: string; now: Date }
): Promise<boolean> {
  const row = await tx.reconciliationRun.findFirst({
    where: {
      id: lease.runId,
      status: 'RUNNING',
      leaseOwner: lease.owner,
      leaseExpiresAt: { gt: lease.now },
    },
    select: { id: true },
  });
  return Boolean(row);
}

export function createPrismaReconciliationRepository(
  client: PrismaLike = getDefaultClient()
): ReconciliationRepository {
  return {
    async acquireLease(input) {
      await client.reconciliationRun.updateMany({
        where: {
          jobName: input.jobName,
          status: 'RUNNING',
          OR: [
            { leaseExpiresAt: { lt: input.now } },
            {
              leaseExpiresAt: null,
              startedAt: {
                lt: new Date(input.now.getTime() - input.leaseMs),
              },
            },
          ],
        },
        data: {
          status: 'FAILED',
          finishedAt: input.now,
          error: 'RECONCILIATION_LEASE_EXPIRED',
          leaseExpiresAt: null,
        },
      });

      try {
        const run = await client.reconciliationRun.create({
          data: {
            jobName: input.jobName,
            status: 'RUNNING',
            startedAt: input.now,
            leaseOwner: input.owner,
            leaseExpiresAt: new Date(input.now.getTime() + input.leaseMs),
          },
        });
        return { runId: run.id };
      } catch (error: any) {
        if (error?.code === 'P2002') return null;
        throw error;
      }
    },

    async renewLease(input) {
      const updated = await client.reconciliationRun.updateMany({
        where: {
          id: input.runId,
          status: 'RUNNING',
          leaseOwner: input.owner,
          leaseExpiresAt: { gt: input.now },
        },
        data: {
          leaseExpiresAt: new Date(input.now.getTime() + input.leaseMs),
        },
      });
      return updated.count === 1;
    },

    async finishRun(input) {
      const updated = await client.reconciliationRun.updateMany({
        where: {
          id: input.runId,
          status: 'RUNNING',
          leaseOwner: input.owner,
        },
        data: {
          status: input.status,
          finishedAt: input.now,
          counts: input.counts as any,
          error: input.error,
          leaseExpiresAt: null,
        },
      });
      return updated.count === 1;
    },

    async scanStaleAttempts(input) {
      const attempts = await client.paymentAttempt.findMany({
        where: {
          status: { in: ['CREATING', 'OPEN'] },
          updatedAt: { lte: input.olderThan },
        },
        include: {
          order: {
            include: {
              items: true,
              user: { select: { email: true } },
            },
          },
        },
        orderBy: { updatedAt: 'asc' },
        take: input.limit,
      });
      return attempts.map(toAttemptRecord);
    },

    async confirmPaid(input) {
      return client.$transaction(async (tx: any) => {
        if (!(await holdsLease(tx, input.lease))) return 'lease_lost' as const;
        return confirmPaidInTransaction(tx, {
          attemptId: input.attemptId,
          orderId: input.orderId,
          sessionId: input.sessionId,
          paymentIntentId: input.paymentIntentId,
          source: 'reconciliation',
          reason: 'reconciliation_verified_stripe_session',
          now: input.now,
        });
      });
    },

    async releaseExpired(input) {
      return client.$transaction(async (tx: any) => {
        if (!(await holdsLease(tx, input.lease))) return 'lease_lost' as const;
        const order = await tx.order.findUnique({
          where: { orderNumber: input.orderNumber },
        });
        if (!order) return 'not_found';
        if (
          ['PAID', 'PARTIALLY_REFUNDED', 'REFUNDED'].includes(
            order.paymentStatus
          )
        ) {
          return 'already_paid';
        }
        if (
          ['FAILED', 'CANCELLED', 'REFUNDED', 'SHIPPED', 'DELIVERED'].includes(
            order.status
          )
        ) {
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
        return released ? 'released' : 'already_closed';
      });
    },

    async flagAttemptReview(input) {
      return client.$transaction(async (tx: any) => {
        if (!(await holdsLease(tx, input.lease))) return false;
        await tx.paymentAttempt.updateMany({
          where: { id: input.attemptId },
          data: {
            needsReview: true,
            needsReviewReason: input.reason.slice(0, 300),
            lastSyncedAt: input.now,
          },
        });
        await tx.order.updateMany({
          where: { id: input.orderId },
          data: {
            needsReview: true,
            needsReviewReason: input.reason.slice(0, 300),
          },
        });
        return true;
      });
    },

    async scanPendingRefunds(input) {
      const rows = await client.refund.findMany({
        where: {
          status: 'PENDING',
          updatedAt: { lte: input.olderThan },
        },
        include: { order: { select: { orderNumber: true } } },
        orderBy: [{ updatedAt: 'asc' }],
        take: input.limit,
      });
      return rows.map(toRefundRecord);
    },

    async markRefundReview(input) {
      return client.$transaction(async (tx: any) => {
        if (!(await holdsLease(tx, input.lease))) return false;
        const refund = await tx.refund.findUnique({
          where: { id: input.refundId },
        });
        if (!refund) return true;
        await tx.refund.updateMany({
          where: { id: refund.id },
          data: {
            failureReason: `NEEDS_REVIEW:${input.reason}`.slice(0, 300),
          },
        });
        await tx.order.updateMany({
          where: { id: refund.orderId },
          data: {
            needsReview: true,
            needsReviewReason: input.reason.slice(0, 300),
          },
        });
        return true;
      });
    },

    async releaseExpiredWebhookLeases(now, lease) {
      const row = await client.reconciliationRun.findFirst({
        where: {
          id: lease.runId,
          status: 'RUNNING',
          leaseOwner: lease.owner,
          leaseExpiresAt: { gt: lease.now },
        },
        select: { id: true },
      });
      if (!row) return 0;
      const result = await client.webhookEvent.updateMany({
        where: {
          status: 'PROCESSING',
          leaseExpiresAt: { lt: now },
        },
        data: {
          status: 'FAILED',
          leaseExpiresAt: null,
          nextAttemptAt: now,
          lastError: 'RECONCILIATION_LEASE_EXPIRED',
        },
      });
      return result.count;
    },

    async countWebhookSummary(now) {
      const [deadLetter, failed, needsReview, staleProcessing] =
        await Promise.all([
          client.webhookEvent.count({ where: { status: 'DEAD_LETTER' } }),
          client.webhookEvent.count({ where: { status: 'FAILED' } }),
          client.webhookEvent.count({ where: { status: 'NEEDS_REVIEW' } }),
          client.webhookEvent.count({
            where: {
              status: 'PROCESSING',
              leaseExpiresAt: { lt: now },
            },
          }),
        ]);
      return { deadLetter, failed, needsReview, staleProcessing };
    },

    async flagLocalInconsistencies(input) {
      return client.$transaction(async (tx: any) => {
        if (!(await holdsLease(tx, input.lease))) return 0;
        let flagged = 0;
        const paidOrders = await tx.order.findMany({
          where: {
            paymentStatus: 'PAID',
            paymentAttempts: { none: { status: 'PAID' } },
          },
          select: { id: true },
          take: input.limit,
        });
        if (paidOrders.length > 0) {
          const updated = await tx.order.updateMany({
            where: { id: { in: paidOrders.map((row: any) => row.id) } },
            data: {
              needsReview: true,
              needsReviewReason: 'PAID_ORDER_WITHOUT_PAID_ATTEMPT',
            },
          });
          flagged += updated.count;
        }

        const badReservations = await tx.inventoryReservation.findMany({
          where: {
            status: 'CONSUMED',
            order: { paymentStatus: { in: ['PENDING', 'FAILED'] } },
          },
          select: { orderId: true },
          take: input.limit,
        });
        const orderIds = [
          ...new Set(badReservations.map((row: any) => row.orderId as string)),
        ];
        if (orderIds.length > 0) {
          const updated = await tx.order.updateMany({
            where: { id: { in: orderIds } },
            data: {
              needsReview: true,
              needsReviewReason: 'CONSUMED_RESERVATION_ON_UNPAID_ORDER',
            },
          });
          flagged += updated.count;
        }
        return flagged;
      });
    },
  };
}
