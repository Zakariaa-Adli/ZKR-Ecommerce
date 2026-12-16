import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createStructuredLogger,
  redactString,
  sanitizeLogFields,
} from '../src/lib/structured-logger';
import { InMemoryRateLimiter } from '../src/lib/rate-limit';
import {
  buildOperationalSnapshot,
  requeueDeadLetterOutbox,
  type OperationalCounts,
} from '../src/lib/operational-health';

const NOW = new Date('2026-12-16T12:00:00.000Z');

function cleanCounts(): OperationalCounts {
  return {
    attempts: { OPEN: 2, PAID: 5 },
    webhooks: { PROCESSED: 10, RECEIVED: 1 },
    outbox: { SENT: 4, PENDING: 1 },
    refunds: { PENDING: 1, SUCCEEDED: 2 },
    attemptsNeedsReview: 0,
    ordersNeedsReview: 0,
    ordersPaid: 5,
    refundsNeedsReview: 0,
  };
}

test('M7 structured logger redacts PII and secrets and remains valid JSON', () => {
  const lines: string[] = [];
  const logger = createStructuredLogger({
    sink: (line) => lines.push(line),
    now: () => NOW,
  });
  logger.info('payment.event', {
    orderId: 'order_1',
    email: 'customer@example.invalid',
    authorization: 'Bearer abc',
    nested: {
      token: 'tok_123',
      note: 'sk_live_supersecretvalue',
    },
    status: 'paid',
    longText: 'x'.repeat(600),
  });

  assert.equal(lines.length, 1);
  const parsed = JSON.parse(lines[0]);
  assert.equal(parsed.level, 'info');
  assert.equal(parsed.timestamp, NOW.toISOString());
  assert.equal(parsed.orderId, 'order_1');
  assert.equal(parsed.email, '[REDACTED]');
  assert.equal(parsed.authorization, '[REDACTED]');
  assert.equal(parsed.nested.token, '[REDACTED]');
  assert.equal(parsed.nested.note, '[REDACTED]');
  assert.equal(parsed.longText.length, 501);
  assert.equal(lines[0].includes('customer@example.invalid'), false);
  assert.equal(lines[0].includes('supersecretvalue'), false);

  assert.equal(redactString('postgresql://user:pass@host/db'), '[REDACTED]');
  assert.deepEqual(sanitizeLogFields({ apiKey: 'secret', count: 2 }), {
    apiKey: '[REDACTED]',
    count: 2,
  });
});

test('M7 in-memory rate limiter blocks over-limit requests and resets by window', () => {
  const limiter = new InMemoryRateLimiter();
  const base = { limit: 2, windowMs: 1000, now: 1000 };
  assert.equal(limiter.check('key', base).allowed, true);
  assert.equal(limiter.check('key', base).allowed, true);
  const blocked = limiter.check('key', base);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.remaining, 0);
  assert.equal(blocked.retryAfterSeconds, 1);
  assert.equal(limiter.check('other-key', base).allowed, true);
  const afterWindow = limiter.check('key', { ...base, now: 2001 });
  assert.equal(afterWindow.allowed, true);
  assert.equal(afterWindow.remaining, 1);
});

test('M7 operational snapshot reports health, degraded states and metrics without PII', () => {
  const ok = buildOperationalSnapshot({
    databaseOk: true,
    counts: cleanCounts(),
    latestRun: {
      status: 'SUCCEEDED',
      startedAt: new Date(NOW.getTime() - 60_000).toISOString(),
      finishedAt: NOW.toISOString(),
      leaseExpiresAt: null,
      counts: { paidConfirmed: 1 },
      hasError: false,
    },
    now: NOW,
  });
  assert.equal(ok.status, 'ok');
  assert.equal(ok.checks.database, true);
  assert.equal(ok.metrics.payment_orders_paid, 5);
  assert.equal(ok.metrics.payment_attempts_open, 2);
  assert.equal(ok.metrics.payment_webhooks_processed, 10);
  assert.equal(ok.metrics.payment_outbox_sent, 4);
  assert.equal(ok.metrics.payment_refunds_pending, 1);

  const deadLetter = cleanCounts();
  deadLetter.webhooks.DEAD_LETTER = 1;
  const degraded = buildOperationalSnapshot({
    databaseOk: true,
    counts: deadLetter,
    latestRun: null,
    now: NOW,
  });
  assert.equal(degraded.status, 'degraded');
  assert.equal(degraded.checks.webhookDeadLetter, 1);
  assert.equal(degraded.metrics.payment_webhook_dead_letter, 1);

  const review = cleanCounts();
  review.attemptsNeedsReview = 2;
  assert.equal(
    buildOperationalSnapshot({
      databaseOk: true,
      counts: review,
      latestRun: null,
      now: NOW,
    }).status,
    'degraded'
  );

  const staleRun = buildOperationalSnapshot({
    databaseOk: true,
    counts: cleanCounts(),
    latestRun: {
      status: 'RUNNING',
      startedAt: new Date(NOW.getTime() - 30 * 60_000).toISOString(),
      finishedAt: null,
      leaseExpiresAt: new Date(NOW.getTime() - 60_000).toISOString(),
      counts: null,
      hasError: false,
    },
    now: NOW,
  });
  assert.equal(staleRun.status, 'degraded');
  assert.equal(staleRun.checks.staleReconciliationRun, true);

  const failedRun = buildOperationalSnapshot({
    databaseOk: true,
    counts: cleanCounts(),
    latestRun: {
      status: 'FAILED',
      startedAt: NOW.toISOString(),
      finishedAt: NOW.toISOString(),
      leaseExpiresAt: null,
      counts: null,
      hasError: true,
    },
    now: NOW,
  });
  assert.equal(failedRun.status, 'degraded');
  assert.equal(failedRun.checks.latestReconciliationFailed, true);

  const down = buildOperationalSnapshot({
    databaseOk: false,
    counts: cleanCounts(),
    latestRun: null,
    now: NOW,
  });
  assert.equal(down.status, 'unhealthy');
});

test('M7 real operational repository requeues only bounded selected rows and clears lease token', async () => {
  let findArgs: any = null;
  let updateArgs: any = null;
  const tx = {
    outboxMessage: {
      async findMany(args: any) {
        findArgs = args;
        return [{ id: 'outbox_a' }, { id: 'outbox_b' }];
      },
      async updateMany(args: any) {
        updateArgs = args;
        return { count: 2 };
      },
    },
  };
  const client = {
    async $transaction(fn: (trx: any) => Promise<number>) {
      return fn(tx);
    },
  } as any;
  const previousDatabaseUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL =
    'postgresql://user:pass@127.0.0.1:5432/db?connect_timeout=1';
  try {
    const mod: any = await import('../src/lib/operational-repository');
    const createPrismaOperationalRepository =
      mod.createPrismaOperationalRepository ??
      mod.default?.createPrismaOperationalRepository;
    const repo = createPrismaOperationalRepository(client);
    const count = await repo.requeueDeadLetterOutbox({ limit: 2, now: NOW });
    assert.equal(count, 2);
  } finally {
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
  }
  assert.equal(findArgs.take, 2);
  assert.equal(findArgs.where.status, 'DEAD_LETTER');
  assert.deepEqual(updateArgs.where.id.in, ['outbox_a', 'outbox_b']);
  assert.equal(updateArgs.where.status, 'DEAD_LETTER');
  assert.equal(updateArgs.data.status, 'PENDING');
  assert.equal(updateArgs.data.attempts, 0);
  assert.equal(updateArgs.data.leaseExpiresAt, null);
  assert.equal(updateArgs.data.leaseToken, null);
  assert.equal(updateArgs.data.nextAttemptAt, NOW);
});

test('M7 recovery requeues dead-letter outbox within bounds and validates IDs', async () => {
  let captured: any = null;
  const repo = {
    async requeueDeadLetterOutbox(input: any) {
      captured = input;
      return 3;
    },
  };

  const result = await requeueDeadLetterOutbox(repo, {
    limit: 500,
    id: 'outbox_1',
    now: NOW,
  });
  assert.deepEqual(result, { requeued: 3 });
  assert.equal(captured.limit, 100);
  assert.equal(captured.id, 'outbox_1');
  assert.equal(captured.now, NOW);

  await requeueDeadLetterOutbox(repo, { limit: 0, now: NOW });
  assert.equal(captured.limit, 1);
  assert.equal(captured.id, null);

  const invalid = await requeueDeadLetterOutbox(repo, {
    id: 'x'.repeat(101),
    now: NOW,
  });
  assert.deepEqual(invalid, { error: 'INVALID_OUTBOX_ID' });
});
