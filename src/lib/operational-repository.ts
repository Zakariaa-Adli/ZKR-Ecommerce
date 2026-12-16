import prismaClient from './prisma';
import type {
  OperationalCounts,
  OperationalLatestRun,
} from './operational-health';

type PrismaLike = typeof prismaClient;

function toRecord(rows: Array<{ status: string; _count: { _all: number } }>): Record<string, number> {
  const record: Record<string, number> = {};
  for (const row of rows) record[row.status] = row._count._all;
  return record;
}

export function createPrismaOperationalRepository(
  client: PrismaLike = prismaClient
) {
  return {
    async ping(): Promise<boolean> {
      try {
        await client.$queryRaw`SELECT 1`;
        return true;
      } catch {
        return false;
      }
    },

    async getCounts(): Promise<OperationalCounts> {
      const [
        attemptGroups,
        webhookGroups,
        outboxGroups,
        refundGroups,
        attemptsNeedsReview,
        ordersNeedsReview,
        ordersPaid,
        refundsNeedsReview,
      ] = await Promise.all([
        client.paymentAttempt.groupBy({
          by: ['status'],
          _count: { _all: true },
        }),
        client.webhookEvent.groupBy({
          by: ['status'],
          _count: { _all: true },
        }),
        client.outboxMessage.groupBy({
          by: ['status'],
          _count: { _all: true },
        }),
        client.refund.groupBy({
          by: ['status'],
          _count: { _all: true },
        }),
        client.paymentAttempt.count({ where: { needsReview: true } }),
        client.order.count({ where: { needsReview: true } }),
        client.order.count({ where: { paymentStatus: 'PAID' } }),
        client.refund.count({
          where: {
            OR: [
              { status: 'PENDING' },
              { failureReason: { startsWith: 'NEEDS_REVIEW' } },
            ],
          },
        }),
      ]);

      return {
        attempts: toRecord(attemptGroups as any),
        webhooks: toRecord(webhookGroups as any),
        outbox: toRecord(outboxGroups as any),
        refunds: toRecord(refundGroups as any),
        attemptsNeedsReview,
        ordersNeedsReview,
        ordersPaid,
        refundsNeedsReview,
      };
    },

    async getLatestReconciliationRun(): Promise<OperationalLatestRun> {
      const run = await client.reconciliationRun.findFirst({
        where: { jobName: 'payment-reconciliation' },
        orderBy: { startedAt: 'desc' },
      });
      if (!run) return null;
      return {
        status: run.status,
        startedAt: run.startedAt.toISOString(),
        finishedAt: run.finishedAt ? run.finishedAt.toISOString() : null,
        leaseExpiresAt: run.leaseExpiresAt
          ? run.leaseExpiresAt.toISOString()
          : null,
        counts:
          run.counts && typeof run.counts === 'object'
            ? (run.counts as Record<string, unknown>)
            : null,
        hasError: Boolean(run.error),
      };
    },

    async requeueDeadLetterOutbox(input: {
      id?: string | null;
      limit: number;
      now: Date;
    }): Promise<number> {
      const limit = Math.max(1, Math.min(100, Math.floor(input.limit || 1)));
      return client.$transaction(async (tx: any) => {
        const candidates = await tx.outboxMessage.findMany({
          where: {
            status: 'DEAD_LETTER',
            ...(input.id ? { id: input.id } : {}),
          },
          select: { id: true },
          orderBy: [{ createdAt: 'asc' }],
          take: limit,
        });
        const ids = candidates.map((row: { id: string }) => row.id);
        if (ids.length === 0) return 0;
        const result = await tx.outboxMessage.updateMany({
          where: {
            id: { in: ids },
            status: 'DEAD_LETTER',
          },
          data: {
            status: 'PENDING',
            attempts: 0,
            nextAttemptAt: input.now,
            leaseExpiresAt: null,
            leaseToken: null,
            lastError: null,
            sentAt: null,
          },
        });
        return result.count;
      });
    },
  };
}
