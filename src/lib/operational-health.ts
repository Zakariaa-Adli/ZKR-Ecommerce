export type OperationalCounts = {
  attempts: Record<string, number>;
  webhooks: Record<string, number>;
  outbox: Record<string, number>;
  refunds: Record<string, number>;
  attemptsNeedsReview: number;
  ordersNeedsReview: number;
  ordersPaid: number;
  refundsNeedsReview: number;
};

export type OperationalLatestRun = {
  status: string;
  startedAt: string;
  finishedAt: string | null;
  leaseExpiresAt: string | null;
  counts: Record<string, unknown> | null;
  hasError: boolean;
} | null;

export type OperationalSnapshot = {
  status: 'ok' | 'degraded' | 'unhealthy';
  timestamp: string;
  checks: Record<string, boolean | number>;
  metrics: Record<string, number>;
  latestReconciliationRun: OperationalLatestRun;
};

export function buildOperationalSnapshot(input: {
  databaseOk: boolean;
  counts: OperationalCounts;
  latestRun: OperationalLatestRun;
  now: Date;
  staleRunAfterMs?: number;
}): OperationalSnapshot {
  const staleAfter = input.staleRunAfterMs ?? 15 * 60 * 1000;
  const webhookDeadLetter = input.counts.webhooks.DEAD_LETTER ?? 0;
  const webhookFailed = input.counts.webhooks.FAILED ?? 0;
  const webhookNeedsReview = input.counts.webhooks.NEEDS_REVIEW ?? 0;
  const outboxDeadLetter = input.counts.outbox.DEAD_LETTER ?? 0;
  const outboxFailed = input.counts.outbox.FAILED ?? 0;

  let staleReconciliationRun = false;
  if (
    input.latestRun &&
    input.latestRun.status === 'RUNNING'
  ) {
    const reference = input.latestRun.leaseExpiresAt
      ? new Date(input.latestRun.leaseExpiresAt).getTime()
      : new Date(input.latestRun.startedAt).getTime() + staleAfter;
    staleReconciliationRun = reference < input.now.getTime();
  }

  const checks: Record<string, boolean | number> = {
    database: input.databaseOk,
    webhookDeadLetter,
    webhookFailed,
    webhookNeedsReview,
    outboxDeadLetter,
    outboxFailed,
    attemptsNeedsReview: input.counts.attemptsNeedsReview,
    ordersNeedsReview: input.counts.ordersNeedsReview,
    refundsNeedsReview: input.counts.refundsNeedsReview,
    staleReconciliationRun,
    latestReconciliationFailed: input.latestRun?.status === 'FAILED',
  };

  const metrics: Record<string, number> = {
    payment_attempts_needs_review: input.counts.attemptsNeedsReview,
    payment_orders_needs_review: input.counts.ordersNeedsReview,
    payment_orders_paid: input.counts.ordersPaid,
    payment_refunds_needs_review: input.counts.refundsNeedsReview,
    payment_webhook_dead_letter: webhookDeadLetter,
    payment_webhook_failed: webhookFailed,
    payment_webhook_needs_review: webhookNeedsReview,
    payment_outbox_dead_letter: outboxDeadLetter,
    payment_outbox_failed: outboxFailed,
  };

  for (const [status, value] of Object.entries(input.counts.attempts)) {
    metrics[`payment_attempts_${status.toLowerCase()}`] = value;
  }
  for (const [status, value] of Object.entries(input.counts.webhooks)) {
    if (!(status === 'DEAD_LETTER' || status === 'FAILED' || status === 'NEEDS_REVIEW')) {
      metrics[`payment_webhooks_${status.toLowerCase()}`] = value;
    }
  }
  for (const [status, value] of Object.entries(input.counts.outbox)) {
    if (!(status === 'DEAD_LETTER' || status === 'FAILED')) {
      metrics[`payment_outbox_${status.toLowerCase()}`] = value;
    }
  }
  for (const [status, value] of Object.entries(input.counts.refunds)) {
    metrics[`payment_refunds_${status.toLowerCase()}`] = value;
  }

  const degraded =
    webhookDeadLetter > 0 ||
    webhookFailed > 0 ||
    webhookNeedsReview > 0 ||
    outboxDeadLetter > 0 ||
    outboxFailed > 0 ||
    input.counts.attemptsNeedsReview > 0 ||
    input.counts.ordersNeedsReview > 0 ||
    input.counts.refundsNeedsReview > 0 ||
    staleReconciliationRun ||
    input.latestRun?.status === 'FAILED';

  const status: OperationalSnapshot['status'] = !input.databaseOk
    ? 'unhealthy'
    : degraded
      ? 'degraded'
      : 'ok';

  return {
    status,
    timestamp: input.now.toISOString(),
    checks,
    metrics,
    latestReconciliationRun: input.latestRun,
  };
}

export async function requeueDeadLetterOutbox(
  repository: {
    requeueDeadLetterOutbox(input: {
      id?: string | null;
      limit: number;
      now: Date;
    }): Promise<number>;
  },
  input: { id?: unknown; limit?: unknown; now: Date }
): Promise<{ requeued: number } | { error: string }> {
  const limit =
    typeof input.limit === 'number' && Number.isFinite(input.limit)
      ? Math.max(1, Math.min(100, Math.floor(input.limit)))
      : 25;
  if (
    input.id !== undefined &&
    input.id !== null &&
    (typeof input.id !== 'string' ||
      !input.id ||
      input.id.length > 100)
  ) {
    return { error: 'INVALID_OUTBOX_ID' };
  }
  const id =
    typeof input.id === 'string' && input.id ? input.id : null;
  const requeued = await repository.requeueDeadLetterOutbox({
    id,
    limit,
    now: input.now,
  });
  return { requeued };
}
