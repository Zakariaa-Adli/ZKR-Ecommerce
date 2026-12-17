import { randomUUID } from 'node:crypto';
import type prismaClient from './prisma';
import type {
  OutboxRecord,
  PaymentOutboxRepository,
} from './payment-outbox';
import { sendOrderConfirmationEmail, sendEmail } from './email';
import { buildConfirmationEmail } from './payment-outbox';

type PrismaLike = typeof prismaClient;

function getDefaultClient(): PrismaLike {
  const loaded = require('./prisma') as { default?: PrismaLike };
  if (!loaded.default) throw new Error('PRISMA_CLIENT_UNAVAILABLE');
  return loaded.default;
}

function toOutboxRecord(row: any): OutboxRecord {
  return {
    id: row.id,
    orderId: row.orderId,
    type: row.type,
    dedupeKey: row.dedupeKey,
    recipientEmail: row.recipientEmail ?? null,
    payload:
      row.payload && typeof row.payload === 'object'
        ? (row.payload as Record<string, unknown>)
        : null,
    status: row.status,
    attempts: row.attempts,
    leaseToken: row.leaseToken ?? null,
  };
}

export function createPrismaOutboxRepository(
  client: PrismaLike = getDefaultClient()
): PaymentOutboxRepository {
  return {
    async claimDue(input) {
      const due = await client.outboxMessage.findMany({
        where: {
          OR: [
            {
              status: { in: ['PENDING', 'FAILED'] },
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
        orderBy: [{ createdAt: 'asc' }],
        take: input.limit,
      });

      const claimed: OutboxRecord[] = [];
      for (const row of due) {
        const leaseToken = randomUUID();
        const updated = await client.outboxMessage.updateMany({
          where: {
            id: row.id,
            OR: [
              { status: { in: ['PENDING', 'FAILED'] } },
              { status: 'PROCESSING', leaseExpiresAt: { lte: input.now } },
            ],
          },
          data: {
            status: 'PROCESSING',
            attempts: { increment: 1 },
            leaseExpiresAt: new Date(input.now.getTime() + input.leaseMs),
            leaseToken,
          },
        });
        if (updated.count === 1) {
          claimed.push(
            toOutboxRecord({
              ...row,
              status: 'PROCESSING',
              attempts: row.attempts + 1,
              leaseToken,
            })
          );
        }
      }
      return claimed;
    },

    async markSent(id, leaseToken, now) {
      const updated = await client.outboxMessage.updateMany({
        where: {
          id,
          status: 'PROCESSING',
          leaseToken,
        },
        data: {
          status: 'SENT',
          sentAt: now,
          leaseExpiresAt: null,
          leaseToken: null,
          lastError: null,
        },
      });
      return updated.count === 1;
    },

    async markFailed(input) {
      return client.$transaction(async (tx: any) => {
        const row = await tx.outboxMessage.findUnique({ where: { id: input.id } });
        if (
          !row ||
          row.status !== 'PROCESSING' ||
          !input.leaseToken ||
          row.leaseToken !== input.leaseToken
        ) {
          return 'STALE' as const;
        }
        if (row.attempts >= input.maxAttempts) {
          const updated = await tx.outboxMessage.updateMany({
            where: {
              id: input.id,
              status: 'PROCESSING',
              leaseToken: input.leaseToken,
            },
            data: {
              status: 'DEAD_LETTER',
              leaseExpiresAt: null,
              leaseToken: null,
              lastError: input.error.slice(0, 300),
            },
          });
          return updated.count === 1 ? ('DEAD_LETTER' as const) : ('STALE' as const);
        }
        const delay = Math.min(
          60 * 60 * 1000,
          input.baseDelayMs * 2 ** Math.max(0, row.attempts - 1)
        );
        const updated = await tx.outboxMessage.updateMany({
          where: {
            id: input.id,
            status: 'PROCESSING',
            leaseToken: input.leaseToken,
          },
          data: {
            status: 'FAILED',
            leaseExpiresAt: null,
            leaseToken: null,
            nextAttemptAt: new Date(input.now.getTime() + delay),
            lastError: input.error.slice(0, 300),
          },
        });
        return updated.count === 1 ? ('FAILED' as const) : ('STALE' as const);
      });
    },
  };
}

function normalizeEmailResult(result: {
  success: boolean;
  error?: unknown;
}): { success: boolean; error?: string } {
  if (result.success) return { success: true };
  return {
    success: false,
    error: typeof result.error === 'string' ? result.error : 'email_send_failed',
  };
}

export async function sendOutboxMessage(
  message: OutboxRecord
): Promise<{ success: boolean; error?: string }> {
  if (message.type === 'ORDER_CONFIRMED') {
    const confirmation = buildConfirmationEmail(message);
    if (!confirmation) {
      return { success: false, error: 'invalid_confirmation_payload' };
    }
    return normalizeEmailResult(
      await sendOrderConfirmationEmail(
        confirmation.to,
        confirmation.orderNumber,
        confirmation.total
      )
    );
  }

  if (message.type.startsWith('REFUND_SUCCEEDED')) {
    if (!message.recipientEmail) {
      return { success: false, error: 'recipient_email_missing' };
    }
    const orderNumber =
      typeof message.payload?.orderNumber === 'string'
        ? message.payload.orderNumber
        : 'your order';
    const fullRefund = message.payload?.fullRefund === true;
    return normalizeEmailResult(
      await sendEmail({
        to: message.recipientEmail,
        subject: fullRefund
          ? `Refund completed for order ${orderNumber}`
          : `Partial refund processed for order ${orderNumber}`,
        html: `<p>We processed a ${fullRefund ? 'full' : 'partial'} refund for order ${orderNumber}. Please check your account orders for details.</p>`,
      })
    );
  }

  const subject =
    typeof message.payload?.subject === 'string'
      ? message.payload.subject
      : 'ZKR order update';
  const html =
    typeof message.payload?.html === 'string'
      ? message.payload.html
      : '<p>Your order has an update. Check your account orders.</p>';
  if (!message.recipientEmail) {
    return { success: false, error: 'recipient_email_missing' };
  }
  return normalizeEmailResult(
    await sendEmail({
      to: message.recipientEmail,
      subject,
      html,
    })
  );
}
