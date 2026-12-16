import type { CheckoutLogger } from './checkout-types';

export type OutboxRecord = {
  id: string;
  orderId: string;
  type: string;
  dedupeKey: string;
  recipientEmail: string | null;
  payload: Record<string, unknown> | null;
  status: string;
  attempts: number;
  leaseToken?: string | null;
};

export interface PaymentOutboxRepository {
  claimDue(input: {
    now: Date;
    limit: number;
    leaseMs: number;
  }): Promise<OutboxRecord[]>;
  markSent(id: string, leaseToken: string, now: Date): Promise<boolean>;
  markFailed(input: {
    id: string;
    leaseToken: string;
    error: string;
    now: Date;
    maxAttempts: number;
    baseDelayMs: number;
  }): Promise<'FAILED' | 'DEAD_LETTER' | 'STALE'>;
}

export type OutboxMessageSender = (
  message: OutboxRecord
) => Promise<{ success: boolean; error?: string }>;

export type ProcessOutboxOptions = {
  limit?: number;
  leaseMs?: number;
  maxAttempts?: number;
  baseDelayMs?: number;
  logger?: CheckoutLogger;
};

export type ProcessOutboxResult = {
  claimed: number;
  sent: number;
  failed: number;
  deadLettered: number;
};

const noopLogger: CheckoutLogger = {
  info() {},
  warn() {},
  error() {},
};

export async function processDueOutboxMessages(
  repository: PaymentOutboxRepository,
  sender: OutboxMessageSender,
  now: Date,
  options: ProcessOutboxOptions = {}
): Promise<ProcessOutboxResult> {
  const logger = options.logger ?? noopLogger;
  const limit = Math.max(1, Math.min(100, options.limit ?? 20));
  const maxAttempts = options.maxAttempts ?? 5;
  const baseDelayMs = options.baseDelayMs ?? 60_000;

  const claimed = await repository.claimDue({
    now,
    limit,
    leaseMs: options.leaseMs ?? 60_000,
  });

  const result: ProcessOutboxResult = {
    claimed: claimed.length,
    sent: 0,
    failed: 0,
    deadLettered: 0,
  };

  for (const message of claimed) {
    let outcome: { success: boolean; error?: string };
    try {
      outcome = await sender(message);
    } catch (error) {
      outcome = {
        success: false,
        error: error instanceof Error ? error.name : 'SenderError',
      };
    }

    const leaseToken = message.leaseToken ?? '';
    if (outcome.success) {
      const marked = await repository.markSent(message.id, leaseToken, now);
      if (!marked) {
        logger.warn('payment.outbox_stale_completion', {
          outboxId: message.id,
          orderId: message.orderId,
          outcome: 'sent',
        });
        continue;
      }
      result.sent += 1;
      logger.info('payment.outbox_sent', {
        outboxId: message.id,
        orderId: message.orderId,
        type: message.type,
      });
      continue;
    }

    const status = await repository.markFailed({
      id: message.id,
      leaseToken,
      error: (outcome.error || 'send_failed').slice(0, 300),
      now,
      maxAttempts,
      baseDelayMs,
    });
    if (status === 'STALE') {
      logger.warn('payment.outbox_stale_completion', {
        outboxId: message.id,
        orderId: message.orderId,
        outcome: 'failed',
      });
      continue;
    }
    result.failed += 1;
    if (status === 'DEAD_LETTER') result.deadLettered += 1;
    logger.warn('payment.outbox_failed', {
      outboxId: message.id,
      status,
    });
  }

  return result;
}

export function buildConfirmationEmail(message: OutboxRecord): {
  to: string;
  orderNumber: string;
  total: number;
} | null {
  if (
    message.type !== 'ORDER_CONFIRMED' ||
    !message.recipientEmail ||
    !message.payload
  ) {
    return null;
  }
  const orderNumber =
    typeof message.payload.orderNumber === 'string'
      ? message.payload.orderNumber
      : null;
  const total = Number(message.payload.total);
  if (!orderNumber || !Number.isFinite(total)) return null;
  return { to: message.recipientEmail, orderNumber, total };
}
