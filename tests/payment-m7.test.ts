import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createStructuredLogger,
  redactString,
  sanitizeLogFields,
} from '../src/lib/structured-logger';
import { InMemoryRateLimiter } from '../src/lib/rate-limit';
import { describeEmailFailure } from '../src/lib/email';
import {
  OperationalRedisRateLimiter,
  REDIS_FIXED_WINDOW_SCRIPT,
  enforceOperationalRateLimit,
  getTrustedClientIp,
  operationalRateLimitKey,
} from '../src/lib/operational-rate-limit';
import { readBoundedTextBody } from '../src/lib/request-limits';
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
  let queryArgs: any = null;
  let updateArgs: any = null;
  const tx = {
    async $queryRawUnsafe(sql: string, ...params: any[]) {
      queryArgs = { sql, params };
      return [{ id: 'outbox_a' }, { id: 'outbox_b' }];
    },
    outboxMessage: {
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
  assert.match(queryArgs.sql, /FOR UPDATE SKIP LOCKED/);
  assert.match(queryArgs.sql, /LIMIT \$1/);
  assert.equal(queryArgs.params[0], 2);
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

test('M7 operational rate limit uses one atomic Redis script and enforces the window', async () => {
  assert.match(REDIS_FIXED_WINDOW_SCRIPT, /INCR/);
  assert.match(REDIS_FIXED_WINDOW_SCRIPT, /PEXPIRE/);
  assert.match(REDIS_FIXED_WINDOW_SCRIPT, /PTTL/);

  const counts = new Map<string, number>();
  const calls: Array<{ numKeys: number; args: Array<string | number> }> = [];
  const fakeRedis = {
    async eval(_script: string, numKeys: number, ...args: Array<string | number>) {
      calls.push({ numKeys, args });
      const key = String(args[0]);
      const next = (counts.get(key) ?? 0) + 1;
      counts.set(key, next);
      return [next, Number(args[2])];
    },
  };
  const limiter = new OperationalRedisRateLimiter({
    redis: fakeRedis,
    env: { NODE_ENV: 'production' },
  });

  const first = await limiter.check('ops:test:post_auth:ip', {
    limit: 2,
    windowMs: 60_000,
  });
  assert.equal(first.allowed, true);
  assert.equal(first.remaining, 1);

  const second = await limiter.check('ops:test:post_auth:ip', {
    limit: 2,
    windowMs: 60_000,
  });
  assert.equal(second.allowed, true);
  assert.equal(second.remaining, 0);

  const third = await limiter.check('ops:test:post_auth:ip', {
    limit: 2,
    windowMs: 60_000,
  });
  assert.equal(third.allowed, false);
  if (!third.allowed) {
    assert.equal(third.status, 429);
    assert.equal(third.retryAfterSeconds, 60);
    assert.equal(third.reason, 'RATE_LIMITED');
  }
  assert.equal(calls.length, 3);
  assert.equal(calls[0].numKeys, 1);
  assert.equal(calls[0].args[0], 'ops:test:post_auth:ip');
  assert.equal(calls[0].args[1], '2');
  assert.equal(calls[0].args[2], '60000');
});

test('M7 operational rate limit fails closed in production without Redis and degrades safely otherwise', async () => {
  const productionNoRedis = new OperationalRedisRateLimiter({
    redis: null,
    env: { NODE_ENV: 'production' },
  });
  const blocked = await productionNoRedis.check('ops:k', {
    limit: 10,
    windowMs: 60_000,
  });
  assert.equal(blocked.allowed, false);
  if (!blocked.allowed) {
    assert.equal(blocked.status, 503);
    assert.equal(blocked.reason, 'RATE_LIMIT_UNAVAILABLE');
  }

  const productionError = new OperationalRedisRateLimiter({
    redis: {
      async eval() {
        throw new Error('redis down');
      },
    },
    env: { NODE_ENV: 'production' },
  });
  const errorDecision = await productionError.check('ops:k', {
    limit: 10,
    windowMs: 60_000,
  });
  assert.equal(errorDecision.allowed, false);
  if (!errorDecision.allowed) assert.equal(errorDecision.status, 503);

  const devFallback = new OperationalRedisRateLimiter({
    redis: null,
    env: { NODE_ENV: 'development' },
  });
  const allowed = await devFallback.check('ops:k', {
    limit: 1,
    windowMs: 60_000,
    now: NOW.getTime(),
  });
  assert.equal(allowed.allowed, true);
  const limited = await devFallback.check('ops:k', {
    limit: 1,
    windowMs: 60_000,
    now: NOW.getTime() + 1000,
  });
  assert.equal(limited.allowed, false);
  if (!limited.allowed) assert.equal(limited.status, 429);

  const gate = await enforceOperationalRateLimit({
    bucket: 'operations-test',
    phase: 'pre_auth',
    headers: new Headers(),
    limit: 10,
    windowMs: 60_000,
    limiter: productionNoRedis,
    env: { NODE_ENV: 'production' },
  });
  assert.equal(gate.ok, false);
  if (!gate.ok) {
    assert.equal(gate.status, 503);
    assert.equal(gate.error, 'Rate limit service unavailable');
  }
});

test('M7 trusted client IP ignores arbitrary forwarding headers and separates pre and post auth buckets', () => {
  const spoofed = new Headers({
    'x-forwarded-for': '203.0.113.9, 10.0.0.1',
    'x-real-ip': '203.0.113.10',
  });
  assert.equal(getTrustedClientIp(spoofed, {}), 'unknown-client');
  assert.equal(
    getTrustedClientIp(spoofed, { OPERATIONAL_CLIENT_IP_HEADER: 'x-forwarded-for' }),
    'unknown-client'
  );

  const trusted = new Headers({
    'x-forwarded-for': '203.0.113.9',
    'x-edge-client-ip': '198.51.100.7, 10.0.0.2',
  });
  const env = { OPERATIONAL_CLIENT_IP_HEADER: 'x-edge-client-ip' };
  assert.equal(getTrustedClientIp(trusted, env), '198.51.100.7');

  const preKey = operationalRateLimitKey('operations-recovery', 'pre_auth', trusted, env);
  const postKey = operationalRateLimitKey('operations-recovery', 'post_auth', trusted, env);
  assert.equal(preKey, 'ops:operations-recovery:pre_auth:198.51.100.7');
  assert.equal(postKey, 'ops:operations-recovery:post_auth:198.51.100.7');
  assert.notEqual(preKey, postKey);
});

test('M7 bounded body reader rejects oversized or non-JSON payloads and keeps raw text', async () => {
  const okRequest = new Request('http://localhost/webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: '{"ok":true}',
  });
  const ok = await readBoundedTextBody(okRequest, {
    maxBytes: 64,
    requireJson: true,
  });
  assert.equal(ok.ok, true);
  if (ok.ok) assert.equal(ok.text, '{"ok":true}');

  const declaredLarge = new Request('http://localhost/webhook', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'content-length': '1000',
    },
    body: '{}',
  });
  const declared = await readBoundedTextBody(declaredLarge, {
    maxBytes: 64,
    requireJson: true,
  });
  assert.equal(declared.ok, false);
  if (!declared.ok) {
    assert.equal(declared.status, 413);
    assert.equal(declared.error, 'PAYLOAD_TOO_LARGE');
  }

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"data":"'));
      controller.enqueue(new TextEncoder().encode('x'.repeat(200)));
      controller.close();
    },
  });
  const streamed = new Request('http://localhost/webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: stream,
    duplex: 'half',
  } as RequestInit);
  const streamedResult = await readBoundedTextBody(streamed, {
    maxBytes: 64,
    requireJson: true,
  });
  assert.equal(streamedResult.ok, false);
  if (!streamedResult.ok) assert.equal(streamedResult.status, 413);

  const wrongType = new Request('http://localhost/webhook', {
    method: 'POST',
    headers: { 'content-type': 'text/plain' },
    body: 'hello',
  });
  const wrongResult = await readBoundedTextBody(wrongType, {
    maxBytes: 64,
    requireJson: true,
  });
  assert.equal(wrongResult.ok, false);
  if (!wrongResult.ok) {
    assert.equal(wrongResult.status, 415);
    assert.equal(wrongResult.error, 'UNSUPPORTED_MEDIA_TYPE');
  }

  const emptyRequest = new Request('http://localhost/webhook', {
    method: 'POST',
  });
  const empty = await readBoundedTextBody(emptyRequest, {
    maxBytes: 64,
    requireJson: true,
  });
  assert.equal(empty.ok, true);
  if (empty.ok) assert.equal(empty.text, '');
});

test('M7 email failure descriptions expose only safe error codes and redact provider details', () => {
  const providerError = {
    name: 'validation_error',
    code: 'invalid_to',
    message: 'Recipient customer@example.invalid rejected for sk_test_secretvalue',
    headers: { authorization: 'Bearer re_secret_value' },
    statusCode: 422,
  };
  assert.equal(describeEmailFailure(providerError), 'invalid_to');
  assert.equal(
    describeEmailFailure({ name: 'rate_limit_exceeded', message: 'secret detail' }),
    'rate_limit_exceeded'
  );
  assert.equal(describeEmailFailure(new Error('raw provider stack')), 'Error');
  assert.equal(describeEmailFailure('raw string with secret'), 'UnknownError');

  const lines: string[] = [];
  const logger = createStructuredLogger({
    sink: (line) => lines.push(line),
    now: () => NOW,
  });
  logger.error('email.send_failed', {
    provider: 'resend',
    errorCode: describeEmailFailure(providerError),
    rawError: providerError,
    to: 'customer@example.invalid',
    headers: { authorization: 'Bearer re_secret_value' },
  });
  assert.equal(lines.length, 1);
  assert.equal(lines[0].includes('customer@example.invalid'), false);
  assert.equal(lines[0].includes('re_secret_value'), false);
  assert.equal(lines[0].includes('sk_test_secretvalue'), false);
  assert.equal(lines[0].includes('Recipient'), false);
  const parsed = JSON.parse(lines[0]);
  assert.equal(parsed.errorCode, 'invalid_to');
  assert.equal(parsed.rawError.name, '[REDACTED]');
  assert.equal(parsed.rawError.code, 'invalid_to');
  assert.equal(parsed.rawError.message, '[REDACTED]');
  assert.equal(parsed.rawError.headers.authorization, '[REDACTED]');
  assert.equal(parsed.to, '[REDACTED]');
  assert.equal(parsed.headers.authorization, '[REDACTED]');
});
