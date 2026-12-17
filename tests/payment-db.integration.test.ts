import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { PrismaClient } from '@prisma/client';

/**
 * Real PostgreSQL integration tests for financial invariants.
 *
 * These tests are intentionally opt-in and refuse to run unless a separate
 * disposable database URL is supplied:
 *   PAYMENT_DB_INTEGRATION_URL=postgresql://...
 *   PAYMENT_DB_INTEGRATION_CONFIRM_DISPOSABLE=1
 *
 * The disposable URL must differ from DATABASE_URL and DIRECT_URL so the
 * project's configured (possibly production) database is never touched.
 * Apply migrations to that disposable database before running this file.
 */

const integrationUrl = process.env.PAYMENT_DB_INTEGRATION_URL;
const confirmed = process.env.PAYMENT_DB_INTEGRATION_CONFIRM_DISPOSABLE === '1';
const configuredUrls = [process.env.DATABASE_URL, process.env.DIRECT_URL].filter(
  Boolean
);
const sameAsConfigured =
  Boolean(integrationUrl) && configuredUrls.includes(integrationUrl);
const skip = !integrationUrl
  ? 'PAYMENT_DB_INTEGRATION_URL is not configured; real PostgreSQL test skipped.'
  : !confirmed
    ? 'PAYMENT_DB_INTEGRATION_CONFIRM_DISPOSABLE=1 is required.'
    : sameAsConfigured
      ? 'Integration URL must differ from DATABASE_URL/DIRECT_URL.'
      : false;

const NOW = new Date('2026-12-16T12:00:00.000Z');

async function loadExport<T = any>(modulePath: string, name: string): Promise<T> {
  const mod: any = await import(modulePath);
  const value = mod?.[name] ?? mod?.default?.[name];
  if (value === undefined) {
    throw new Error(`Missing export ${name} from ${modulePath}`);
  }
  return value as T;
}

// Native Prisma engines may be unavailable in restricted environments. When
// PAYMENT_DB_USE_PG_DRIVER=1, tests use a pre-generated driver-adapter client
// (WASM query engine plus pg) without changing the production Prisma client.
async function makePrisma(): Promise<PrismaClient> {
  if (process.env.PAYMENT_DB_USE_PG_DRIVER === '1') {
    const generatedClientPath = process.env.PAYMENT_DB_GENERATED_CLIENT;
    const adapterModulePath = process.env.PAYMENT_DB_PG_ADAPTER_MODULE;
    if (!generatedClientPath || !adapterModulePath) {
      throw new Error(
        'PAYMENT_DB_GENERATED_CLIENT and PAYMENT_DB_PG_ADAPTER_MODULE are required when PAYMENT_DB_USE_PG_DRIVER=1'
      );
    }
    const adapterRequire = createRequire(adapterModulePath);
    const { PrismaPg } = adapterRequire(adapterModulePath);
    const { Pool } = adapterRequire('pg');
    const generatedRequire = createRequire(generatedClientPath);
    const { PrismaClient: GeneratedPrismaClient } =
      generatedRequire(generatedClientPath);
    const pool = new Pool({ connectionString: integrationUrl });
    const adapter = new PrismaPg(pool);
    const client = new GeneratedPrismaClient({ adapter }) as unknown as PrismaClient;
    const disconnect = client.$disconnect.bind(client);
    client.$disconnect = async () => {
      await disconnect();
      await pool.end().catch(() => undefined);
    };
    return client;
  }
  return new PrismaClient({
    datasources: { db: { url: integrationUrl! } },
  });
}

async function createPaidFixture(prisma: PrismaClient, totalMinor = 10000) {
  const run = randomUUID().slice(0, 12);
  const category = await prisma.category.create({
    data: { name: `Audit Cat ${run}`, slug: `audit-cat-${run}` },
  });
  const product = await prisma.product.create({
    data: {
      name: `Audit Product ${run}`,
      slug: `audit-product-${run}`,
      sku: `AUDIT-${run}`,
      price: totalMinor / 100,
      stock: 10,
      categoryId: category.id,
    },
  });
  const user = await prisma.user.create({
    data: {
      email: `audit-${run}@example.invalid`,
      emailVerified: NOW,
      status: 'active',
    },
  });
  const orderNumber = `AUDIT-${run}`;
  const order = await prisma.order.create({
    data: {
      orderNumber,
      userId: user.id,
      paymentMethod: 'card',
      subtotal: totalMinor / 100,
      tax: 0,
      shipping: 0,
      total: totalMinor / 100,
      currency: 'USD',
      shippingAddress: { address: '1 Test St', city: 'Test', postalCode: '00000' },
      items: {
        create: [
          {
            productId: product.id,
            name: product.name,
            sku: product.sku,
            quantity: 1,
            price: totalMinor / 100,
            total: totalMinor / 100,
          },
        ],
      },
    },
    include: { items: true },
  });
  const attempt = await prisma.paymentAttempt.create({
    data: {
      orderId: order.id,
      userId: user.id,
      idempotencyKey: `audit-key-${run}`,
      amountMinor: totalMinor,
      currency: 'USD',
      status: 'OPEN',
      stripeSessionId: `cs_audit_${run}`,
      activeSlot: `audit-slot-${run}`,
    },
  });
  const reservation = await prisma.inventoryReservation.create({
    data: {
      orderId: order.id,
      orderItemId: order.items[0].id,
      productId: product.id,
      quantity: 1,
      status: 'RESERVED',
    },
  });
  return { run, category, product, user, order, attempt, reservation, orderNumber };
}

async function cleanupFixture(
  prisma: PrismaClient,
  fixture: Awaited<ReturnType<typeof createPaidFixture>>
) {
  const orderWithRelations = await prisma.order.findUnique({
    where: { id: fixture.order.id },
    select: {
      id: true,
      paymentAttempts: { select: { id: true } },
      refunds: { select: { id: true } },
    },
  });
  if (orderWithRelations) {
    await prisma.orderTransition.deleteMany({ where: { orderId: fixture.order.id } });
    await prisma.outboxMessage.deleteMany({ where: { orderId: fixture.order.id } });
    await prisma.inventoryReservation.deleteMany({ where: { orderId: fixture.order.id } });
    // Refunds are deleted only after the fixture order has been explicitly
    // prepared for cleanup. This test database is disposable.
    await prisma.refund.deleteMany({ where: { orderId: fixture.order.id } });
    await prisma.paymentAttempt.deleteMany({ where: { orderId: fixture.order.id } });
    await prisma.orderItem.deleteMany({ where: { orderId: fixture.order.id } });
    await prisma.order.delete({ where: { id: fixture.order.id } });
  }
  await prisma.product.delete({ where: { id: fixture.product.id } });
  await prisma.category.delete({ where: { id: fixture.category.id } });
  await prisma.user.delete({ where: { id: fixture.user.id } });
}

test('DB-A: shared PAID confirmation consumes reservations once and rolls back on failure', { skip }, async () => {
  const prisma = await makePrisma();
  const confirmPaidInTransaction = await loadExport(
    '../src/lib/payment-confirm-core',
    'confirmPaidInTransaction'
  );
  let fixture: Awaited<ReturnType<typeof createPaidFixture>> | null = null;
  try {
    fixture = await createPaidFixture(prisma);
    await assert.rejects(
      prisma.$transaction(async (tx) => {
        await confirmPaidInTransaction(tx as any, {
          attemptId: fixture!.attempt.id,
          orderId: fixture!.order.id,
          sessionId: fixture!.attempt.stripeSessionId!,
          paymentIntentId: `pi_audit_${fixture!.run}`,
          source: 'webhook',
          now: NOW,
        });
        throw new Error('ROLLBACK_SENTINEL');
      }),
      /ROLLBACK_SENTINEL/
    );
    const afterRollback = await prisma.order.findUniqueOrThrow({
      where: { id: fixture.order.id },
    });
    assert.equal(afterRollback.paymentStatus, 'PENDING');
    assert.equal(await prisma.orderTransition.count({ where: { orderId: fixture.order.id } }), 0);
    assert.equal(await prisma.outboxMessage.count({ where: { orderId: fixture.order.id } }), 0);

    const first = await prisma.$transaction((tx) =>
      confirmPaidInTransaction(tx as any, {
        attemptId: fixture!.attempt.id,
        orderId: fixture!.order.id,
        sessionId: fixture!.attempt.stripeSessionId!,
        paymentIntentId: `pi_audit_${fixture!.run}`,
        source: 'webhook',
        now: NOW,
      })
    );
    assert.equal(first, 'confirmed');
    const second = await prisma.$transaction((tx) =>
      confirmPaidInTransaction(tx as any, {
        attemptId: fixture!.attempt.id,
        orderId: fixture!.order.id,
        sessionId: fixture!.attempt.stripeSessionId!,
        paymentIntentId: `pi_audit_${fixture!.run}`,
        source: 'webhook',
        now: NOW,
      })
    );
    assert.equal(second, 'already_confirmed');

    const order = await prisma.order.findUniqueOrThrow({ where: { id: fixture.order.id } });
    const attempt = await prisma.paymentAttempt.findUniqueOrThrow({ where: { id: fixture.attempt.id } });
    const reservation = await prisma.inventoryReservation.findUniqueOrThrow({ where: { id: fixture.reservation.id } });
    assert.equal(order.paymentStatus, 'PAID');
    assert.equal(order.status, 'CONFIRMED');
    assert.equal(attempt.status, 'PAID');
    assert.equal(attempt.activeSlot, null);
    assert.equal(reservation.status, 'CONSUMED');
    assert.ok(reservation.consumedAt instanceof Date);
    assert.equal(await prisma.orderTransition.count({ where: { orderId: fixture.order.id } }), 1);
    assert.equal(await prisma.outboxMessage.count({ where: { orderId: fixture.order.id } }), 1);
  } finally {
    if (fixture) await cleanupFixture(prisma, fixture);
    await prisma.$disconnect();
  }
});

test('DB-B: concurrent refund reservation cannot exceed refundable balance', { skip }, async () => {
  const prisma = await makePrisma();
  const createPrismaRefundRepository = await loadExport(
    '../src/lib/refund-repository',
    'createPrismaRefundRepository'
  );
  let fixture: Awaited<ReturnType<typeof createPaidFixture>> | null = null;
  try {
    fixture = await createPaidFixture(prisma, 10000);
    await prisma.order.update({
      where: { id: fixture.order.id },
      data: {
        paymentStatus: 'PAID',
        status: 'CONFIRMED',
        paymentId: `pi_audit_${fixture.run}`,
      },
    });
    await prisma.paymentAttempt.update({
      where: { id: fixture.attempt.id },
      data: { status: 'PAID', stripePaymentIntentId: `pi_audit_${fixture.run}`, activeSlot: null },
    });
    const repo = createPrismaRefundRepository(prisma as any);
    const input = {
      orderNumber: fixture.orderNumber,
      amountMinor: 6000,
      currency: 'USD',
      reason: 'concurrency_test',
      actorUserId: fixture.user.id,
      actorRole: 'ADMIN',
      now: NOW,
    };
    const results = await Promise.all([
      repo.createPending({ ...input, idempotencyKey: `audit-refund-a-${fixture.run}` }),
      repo.createPending({ ...input, idempotencyKey: `audit-refund-b-${fixture.run}` }),
    ]);
    const success = results.filter((entry) => entry.ok);
    assert.equal(success.length, 1, 'exactly one concurrent refund may reserve the balance');
    const pending = await prisma.refund.findMany({
      where: { orderId: fixture.order.id, status: 'PENDING' },
    });
    assert.equal(pending.reduce((sum, row) => sum + row.amountMinor, 0), 6000);
  } finally {
    if (fixture) await cleanupFixture(prisma, fixture);
    await prisma.$disconnect();
  }
});

test('DB-C: refund attachment is monotonic and handles webhook before attachment', { skip }, async () => {
  const prisma = await makePrisma();
  const createPrismaRefundRepository = await loadExport(
    '../src/lib/refund-repository',
    'createPrismaRefundRepository'
  );
  let fixture: Awaited<ReturnType<typeof createPaidFixture>> | null = null;
  try {
    fixture = await createPaidFixture(prisma, 10000);
    const paymentIntentId = `pi_audit_${fixture.run}`;
    await prisma.order.update({
      where: { id: fixture.order.id },
      data: { paymentStatus: 'PAID', status: 'CONFIRMED', paymentId: paymentIntentId },
    });
    await prisma.paymentAttempt.update({
      where: { id: fixture.attempt.id },
      data: { status: 'PAID', stripePaymentIntentId: paymentIntentId, activeSlot: null },
    });
    const repo = createPrismaRefundRepository(prisma as any);
    const created = await repo.createPending({
      orderNumber: fixture.orderNumber,
      amountMinor: 4000,
      currency: 'USD',
      reason: 'attach_race',
      idempotencyKey: `attach-race-${fixture.run}`,
      actorUserId: fixture.user.id,
      actorRole: 'ADMIN',
      now: NOW,
    });
    assert.equal(created.ok, true);
    if (!created.ok) throw new Error('fixture refund missing');
    const stripeRefund = {
      id: `re_audit_${fixture.run}`,
      status: 'succeeded',
      amount: 4000,
      currency: 'usd',
      payment_intent: paymentIntentId,
      charge: `ch_audit_${fixture.run}`,
      livemode: false,
      metadata: { refundDbId: created.refund.id },
    };
    await repo.attachStripeRefund({
      refundId: created.refund.id,
      stripeRefundId: stripeRefund.id,
      stripeChargeId: stripeRefund.charge,
      stripeStatus: 'pending',
      now: NOW,
    });
    const applied = await repo.applyVerifiedRefund({
      eventId: `evt_attach_${fixture.run}`,
      stripeRefund,
      expectedLivemode: false,
      now: NOW,
    });
    assert.equal(applied.status, 'applied');
    const delayed = await repo.attachStripeRefund({
      refundId: created.refund.id,
      stripeRefundId: stripeRefund.id,
      stripeChargeId: stripeRefund.charge,
      stripeStatus: 'pending',
      now: NOW,
    });
    assert.equal(delayed.status, 'SUCCEEDED');
    const row = await prisma.refund.findUniqueOrThrow({ where: { id: created.refund.id } });
    assert.equal(row.status, 'SUCCEEDED');
    assert.ok(row.refundedAt instanceof Date);
    await assert.rejects(
      repo.attachStripeRefund({
        refundId: created.refund.id,
        stripeRefundId: `re_other_${fixture.run}`,
        stripeChargeId: null,
        stripeStatus: 'pending',
        now: NOW,
      }),
      /REFUND_STRIPE_ID_CONFLICT/
    );

    // Webhook before local attachment: Stripe metadata identifies the local
    // refund while the provider id has not been stored yet.
    const second = await repo.createPending({
      orderNumber: fixture.orderNumber,
      amountMinor: 4000,
      currency: 'USD',
      reason: 'metadata_attach',
      idempotencyKey: `metadata-attach-${fixture.run}`,
      actorUserId: fixture.user.id,
      actorRole: 'ADMIN',
      now: NOW,
    });
    assert.equal(second.ok, true);
    if (!second.ok) throw new Error('second fixture refund missing');
    const metadataApplied = await repo.applyVerifiedRefund({
      eventId: `evt_meta_${fixture.run}`,
      stripeRefund: {
        id: `re_meta_${fixture.run}`,
        status: 'succeeded',
        amount: 4000,
        currency: 'usd',
        payment_intent: paymentIntentId,
        charge: `ch_meta_${fixture.run}`,
        livemode: false,
        metadata: { refundDbId: second.refund.id },
      },
      expectedLivemode: false,
      now: NOW,
    });
    assert.equal(metadataApplied.status, 'applied');
    const updatedOrder = await prisma.order.findUniqueOrThrow({ where: { id: fixture.order.id } });
    assert.equal(updatedOrder.amountRefundedMinor, 8000);

    // Concurrent local attachment and verified webhook application for the
    // same refund must serialize and count the refund exactly once.
    const third = await repo.createPending({
      orderNumber: fixture.orderNumber,
      amountMinor: 2000,
      currency: 'USD',
      reason: 'concurrent_attach',
      idempotencyKey: `concurrent-attach-${fixture.run}`,
      actorUserId: fixture.user.id,
      actorRole: 'ADMIN',
      now: NOW,
    });
    assert.equal(third.ok, true);
    if (!third.ok) throw new Error('third fixture refund missing');
    const concurrentStripeRefund = {
      id: `re_concurrent_${fixture.run}`,
      status: 'succeeded',
      amount: 2000,
      currency: 'usd',
      payment_intent: paymentIntentId,
      charge: `ch_concurrent_${fixture.run}`,
      livemode: false,
      metadata: { refundDbId: third.refund.id },
    };
    await Promise.all([
      repo.attachStripeRefund({
        refundId: third.refund.id,
        stripeRefundId: concurrentStripeRefund.id,
        stripeChargeId: concurrentStripeRefund.charge,
        stripeStatus: 'pending',
        now: NOW,
      }),
      repo.applyVerifiedRefund({
        eventId: `evt_concurrent_${fixture.run}`,
        stripeRefund: concurrentStripeRefund,
        expectedLivemode: false,
        now: NOW,
      }),
    ]);
    const finalRefund = await prisma.refund.findUniqueOrThrow({
      where: { id: third.refund.id },
    });
    assert.equal(finalRefund.status, 'SUCCEEDED');
    assert.equal(finalRefund.stripeRefundId, concurrentStripeRefund.id);
    const fullyRefunded = await prisma.order.findUniqueOrThrow({
      where: { id: fixture.order.id },
    });
    assert.equal(fullyRefunded.amountRefundedMinor, 10000);
    assert.equal(fullyRefunded.paymentStatus, 'REFUNDED');
  } finally {
    if (fixture) await cleanupFixture(prisma, fixture);
    await prisma.$disconnect();
  }
});

test('DB-D: outbox lease token fences stale workers and reclaims expired leases', { skip }, async () => {
  const prisma = await makePrisma();
  const createPrismaOutboxRepository = await loadExport(
    '../src/lib/payment-outbox-repository',
    'createPrismaOutboxRepository'
  );
  let fixture: Awaited<ReturnType<typeof createPaidFixture>> | null = null;
  let outboxId: string | null = null;
  try {
    fixture = await createPaidFixture(prisma);
    const row = await prisma.outboxMessage.create({
      data: {
        orderId: fixture.order.id,
        type: 'ORDER_CONFIRMED',
        dedupeKey: `audit-outbox-${fixture.run}`,
        recipientEmail: 'audit@example.invalid',
        payload: { orderNumber: fixture.orderNumber, total: 100 },
        status: 'PENDING',
        nextAttemptAt: NOW,
      },
    });
    outboxId = row.id;
    const repo = createPrismaOutboxRepository(prisma as any);
    const t1 = NOW;
    const t2 = new Date(NOW.getTime() + 2000);
    const firstClaim = await repo.claimDue({ now: t1, limit: 100, leaseMs: 1000 });
    const claimed1 = firstClaim.find((message: any) => message.id === outboxId);
    assert.ok(claimed1?.leaseToken, 'first worker receives a lease token');
    const secondClaim = await repo.claimDue({ now: t1, limit: 100, leaseMs: 1000 });
    assert.equal(
      secondClaim.some((message: any) => message.id === outboxId),
      false,
      'unexpired lease is not claimed twice'
    );
    const thirdClaim = await repo.claimDue({ now: t2, limit: 100, leaseMs: 1000 });
    const claimed2 = thirdClaim.find((message: any) => message.id === outboxId);
    assert.ok(claimed2?.leaseToken, 'expired lease is reclaimed');
    assert.notEqual(claimed2!.leaseToken, claimed1!.leaseToken);
    assert.equal(
      await repo.markSent(outboxId, claimed1!.leaseToken!, t2),
      false,
      'stale worker cannot mark sent'
    );
    assert.equal(
      await repo.markFailed({
        id: outboxId,
        leaseToken: claimed1!.leaseToken!,
        error: 'stale',
        now: t2,
        maxAttempts: 5,
        baseDelayMs: 60_000,
      }),
      'STALE'
    );
    const mid = await prisma.outboxMessage.findUniqueOrThrow({ where: { id: outboxId } });
    assert.equal(mid.status, 'PROCESSING');
    assert.equal(mid.leaseToken, claimed2!.leaseToken);
    assert.equal(mid.attempts, 2);
    assert.equal(await repo.markSent(outboxId, claimed2!.leaseToken!, t2), true);
    const finalRow = await prisma.outboxMessage.findUniqueOrThrow({ where: { id: outboxId } });
    assert.equal(finalRow.status, 'SENT');
    assert.equal(finalRow.leaseToken, null);
  } finally {
    if (outboxId) {
      await prisma.outboxMessage.deleteMany({ where: { id: outboxId } });
    }
    if (fixture) await cleanupFixture(prisma, fixture);
    await prisma.$disconnect();
  }
});

test('DB-E: reconciliation leases renew, fence stale writers, and bounded requeue clears tokens', { skip }, async () => {
  const prisma = await makePrisma();
  let fixture: Awaited<ReturnType<typeof createPaidFixture>> | null = null;
  const runIds: string[] = [];
  try {
    const createPrismaReconciliationRepository = await loadExport(
      '../src/lib/reconciliation-repository',
      'createPrismaReconciliationRepository'
    );
    const createPrismaOperationalRepository = await loadExport(
      '../src/lib/operational-repository',
      'createPrismaOperationalRepository'
    );
    fixture = await createPaidFixture(prisma);
    const jobName = `audit-reconcile-${fixture.run}`;
    const repo = createPrismaReconciliationRepository(prisma as any);
    const t0 = NOW;
    const leaseA = await repo.acquireLease({
      jobName,
      owner: 'worker-a',
      now: t0,
      leaseMs: 1000,
    });
    assert.ok(leaseA);
    runIds.push(leaseA!.runId);
    assert.equal(
      await repo.acquireLease({ jobName, owner: 'worker-b', now: t0, leaseMs: 1000 }),
      null
    );
    assert.equal(
      await repo.renewLease({
        runId: leaseA!.runId,
        owner: 'worker-a',
        now: new Date(t0.getTime() + 500),
        leaseMs: 1000,
      }),
      true
    );
    assert.equal(
      await repo.acquireLease({
        jobName,
        owner: 'worker-b',
        now: new Date(t0.getTime() + 1000),
        leaseMs: 1000,
      }),
      null,
      'renewed lease is still held'
    );
    const tTakeover = new Date(t0.getTime() + 2000);
    const leaseB = await repo.acquireLease({
      jobName,
      owner: 'worker-b',
      now: tTakeover,
      leaseMs: 1000,
    });
    assert.ok(leaseB);
    runIds.push(leaseB!.runId);
    assert.notEqual(leaseB!.runId, leaseA!.runId);
    const expiredRun = await prisma.reconciliationRun.findUniqueOrThrow({
      where: { id: leaseA!.runId },
    });
    assert.equal(expiredRun.status, 'FAILED');
    assert.equal(
      await repo.renewLease({
        runId: leaseA!.runId,
        owner: 'worker-a',
        now: tTakeover,
        leaseMs: 1000,
      }),
      false
    );
    assert.equal(
      await repo.finishRun({
        runId: leaseA!.runId,
        owner: 'worker-a',
        status: 'SUCCEEDED',
        counts: {},
        error: null,
        now: tTakeover,
      }),
      false,
      'stale worker cannot finish the new run'
    );
    const oldLease = { runId: leaseA!.runId, owner: 'worker-a', now: tTakeover };
    assert.equal(
      await repo.flagAttemptReview({
        attemptId: fixture.attempt.id,
        orderId: fixture.order.id,
        reason: 'STALE_WRITER',
        now: tTakeover,
        lease: oldLease,
      }),
      false
    );
    assert.equal(
      (await prisma.paymentAttempt.findUniqueOrThrow({ where: { id: fixture.attempt.id } }))
        .needsReview,
      false
    );
    const newLease = { runId: leaseB!.runId, owner: 'worker-b', now: tTakeover };
    assert.equal(
      await repo.flagAttemptReview({
        attemptId: fixture.attempt.id,
        orderId: fixture.order.id,
        reason: 'CURRENT_WRITER',
        now: tTakeover,
        lease: newLease,
      }),
      true
    );
    assert.equal(
      (await prisma.paymentAttempt.findUniqueOrThrow({ where: { id: fixture.attempt.id } }))
        .needsReview,
      true
    );

    for (const index of [1, 2]) {
      await prisma.outboxMessage.create({
        data: {
          orderId: fixture.order.id,
          type: `AUDIT_DEAD_${index}`,
          dedupeKey: `audit-dead-${fixture.run}-${index}`,
          status: 'DEAD_LETTER',
          attempts: 5,
          leaseToken: 'stale-token',
          leaseExpiresAt: t0,
          lastError: 'dead',
          createdAt: new Date(0),
        },
      });
    }
    const operational = createPrismaOperationalRepository(prisma as any);
    const requeued = await operational.requeueDeadLetterOutbox({
      limit: 1,
      now: tTakeover,
    });
    assert.equal(requeued, 1);
    const rows = await prisma.outboxMessage.findMany({
      where: { orderId: fixture.order.id, type: { startsWith: 'AUDIT_DEAD_' } },
    });
    assert.equal(rows.length, 2);
    const pending = rows.filter((entry) => entry.status === 'PENDING');
    assert.equal(pending.length, 1, 'requeue is bounded to the requested limit');
    assert.equal(pending[0].attempts, 0);
    assert.equal(pending[0].leaseToken, null);
    assert.equal(pending[0].leaseExpiresAt, null);
    assert.equal(pending[0].lastError, null);
    assert.ok(pending[0].nextAttemptAt instanceof Date);
    assert.equal(
      await repo.finishRun({
        runId: leaseB!.runId,
        owner: 'worker-b',
        status: 'SUCCEEDED',
        counts: {},
        error: null,
        now: tTakeover,
      }),
      true
    );
  } finally {
    if (fixture) await cleanupFixture(prisma, fixture);
    if (runIds.length > 0) {
      await prisma.reconciliationRun.deleteMany({ where: { id: { in: runIds } } });
    }
    await prisma.$disconnect();
  }
});

test('DB-F: NOT VALID check constraints reject invalid money, quantity and stock values', { skip }, async () => {
  const prisma = await makePrisma();
  let fixture: Awaited<ReturnType<typeof createPaidFixture>> | null = null;
  let variantId: string | null = null;
  try {
    fixture = await createPaidFixture(prisma);
    await assert.rejects(
      prisma.refund.create({
        data: {
          orderId: fixture.order.id,
          paymentIntentId: `pi_audit_${fixture.run}`,
          amountMinor: 0,
          currency: 'USD',
        },
      })
    );
    await assert.rejects(
      prisma.order.update({
        where: { id: fixture.order.id },
        data: { amountRefundedMinor: -1 },
      })
    );
    await assert.rejects(
      prisma.inventoryReservation.update({
        where: { id: fixture.reservation.id },
        data: { quantity: 0 },
      })
    );
    await assert.rejects(
      prisma.product.update({
        where: { id: fixture.product.id },
        data: { stock: -1 },
      })
    );
    await assert.rejects(
      prisma.productVariant.create({
        data: {
          name: 'Audit Variant Invalid',
          sku: `AUDIT-VAR-${fixture.run}`,
          price: 1,
          stock: -1,
          attributes: {},
          productId: fixture.product.id,
        },
      })
    );

    const refund = await prisma.refund.create({
      data: {
        orderId: fixture.order.id,
        paymentIntentId: `pi_audit_${fixture.run}`,
        amountMinor: 1,
        currency: 'USD',
      },
    });
    assert.equal(refund.amountMinor, 1);
    const variant = await prisma.productVariant.create({
      data: {
        name: 'Audit Variant Valid',
        sku: `AUDIT-OK-${fixture.run}`,
        price: 1,
        stock: 1,
        attributes: {},
        productId: fixture.product.id,
      },
    });
    variantId = variant.id;
    const healthy = await prisma.order.findUniqueOrThrow({
      where: { id: fixture.order.id },
    });
    assert.equal(healthy.amountRefundedMinor, 0);
  } finally {
    if (variantId) {
      await prisma.productVariant.deleteMany({ where: { id: variantId } });
    }
    if (fixture) await cleanupFixture(prisma, fixture);
    await prisma.$disconnect();
  }
});

test('DB-G: webhook release rules protect inventory for open, paid and duplicate events', { skip }, async () => {
  const prisma = await makePrisma();
  const processStripeWebhook = await loadExport(
    '../src/lib/payment-webhook',
    'processStripeWebhook'
  );
  const createPrismaPaymentWebhookRepository = await loadExport(
    '../src/lib/payment-webhook-repository',
    'createPrismaPaymentWebhookRepository'
  );
  let fixtureA: Awaited<ReturnType<typeof createPaidFixture>> | null = null;
  let fixtureB: Awaited<ReturnType<typeof createPaidFixture>> | null = null;
  const eventIds: string[] = [];
  try {
    fixtureA = await createPaidFixture(prisma);
    fixtureB = await createPaidFixture(prisma);
    const repository = createPrismaPaymentWebhookRepository(prisma as any);
    let session: any = null;
    let paymentIntent: any = null;
    const stripe = {
      async verifyWebhook(rawBody: string) {
        return JSON.parse(rawBody);
      },
      async retrieveSession() {
        return session;
      },
      async retrievePaymentIntent() {
        return paymentIntent;
      },
    };

    const baseSession = (fixture: NonNullable<typeof fixtureA>) => ({
      id: fixture.attempt.stripeSessionId,
      url: 'https://checkout.stripe.com/c/pay/test',
      status: 'open',
      payment_status: 'unpaid',
      expires_at: Math.floor(NOW.getTime() / 1000) + 3600,
      amount_total: 10000,
      currency: 'usd',
      metadata: {
        orderId: fixture.orderNumber,
        orderNumber: fixture.orderNumber,
        orderDbId: fixture.order.id,
        attemptId: fixture.attempt.id,
      },
      client_reference_id: fixture.orderNumber,
      payment_intent: null,
      livemode: false,
    });
    const runWebhook = async (
      fixture: NonNullable<typeof fixtureA>,
      eventId: string,
      type: string
    ) => {
      eventIds.push(eventId);
      return processStripeWebhook(
        {
          repository,
          stripe,
          expectedLivemode: false,
          now: () => NOW,
        },
        {
          rawBody: JSON.stringify({
            id: eventId,
            type,
            created: Math.floor(NOW.getTime() / 1000),
            livemode: false,
            data: { object: { id: fixture.attempt.stripeSessionId } },
          }),
          signature: 'sig_test',
        }
      );
    };

    const stockBefore = (await prisma.product.findUniqueOrThrow({ where: { id: fixtureA.product.id } })).stock;
    session = baseSession(fixtureA);
    const openFailed = await runWebhook(
      fixtureA,
      `evt_g_open_${fixtureA.run}`,
      'checkout.session.async_payment_failed'
    );
    assert.equal(openFailed.body.status, 'needs_review');
    assert.equal(openFailed.body.reason, 'SESSION_NOT_AUTHORITATIVELY_RELEASABLE');
    let orderA = await prisma.order.findUniqueOrThrow({ where: { id: fixtureA.order.id } });
    let attemptA = await prisma.paymentAttempt.findUniqueOrThrow({ where: { id: fixtureA.attempt.id } });
    let reservationA = await prisma.inventoryReservation.findUniqueOrThrow({ where: { id: fixtureA.reservation.id } });
    assert.equal(orderA.status, 'PENDING');
    assert.equal(orderA.paymentStatus, 'PENDING');
    assert.equal(attemptA.status, 'OPEN');
    assert.equal(reservationA.status, 'RESERVED');
    assert.equal((await prisma.product.findUniqueOrThrow({ where: { id: fixtureA.product.id } })).stock, stockBefore);
    const reviewTransitions = await prisma.orderTransition.findMany({
      where: { orderId: fixtureA.order.id, action: 'PAYMENT_VERIFICATION_REVIEW' },
      orderBy: { createdAt: 'asc' },
    });
    assert.equal(reviewTransitions.length, 1);
    assert.equal(reviewTransitions[0].reason, 'SESSION_NOT_AUTHORITATIVELY_RELEASABLE');
    assert.equal(reviewTransitions[0].previousPaymentStatus, 'PENDING');
    assert.equal(reviewTransitions[0].newPaymentStatus, 'PENDING');
    assert.equal(reviewTransitions[0].previousFulfillmentStatus, 'PENDING');
    assert.equal(reviewTransitions[0].newFulfillmentStatus, 'PENDING');
    assert.equal((reviewTransitions[0].metadata as any).eventId, `evt_g_open_${fixtureA.run}`);

    session = {
      ...baseSession(fixtureA),
      status: 'complete',
      payment_status: 'paid',
      payment_intent: `pi_g_${fixtureA.run}`,
    };
    const paidRelease = await runWebhook(
      fixtureA,
      `evt_g_paid_${fixtureA.run}`,
      'checkout.session.async_payment_failed'
    );
    assert.equal(paidRelease.body.status, 'needs_review');
    assert.equal(paidRelease.body.reason, 'PAID_SESSION_RELEASE_BLOCKED');
    orderA = await prisma.order.findUniqueOrThrow({ where: { id: fixtureA.order.id } });
    assert.equal(orderA.status, 'PENDING');
    assert.equal(orderA.paymentStatus, 'PENDING');
    assert.equal((await prisma.product.findUniqueOrThrow({ where: { id: fixtureA.product.id } })).stock, stockBefore);
    assert.equal(
      await prisma.orderTransition.count({
        where: { orderId: fixtureA.order.id, action: 'PAYMENT_VERIFICATION_REVIEW' },
      }),
      2
    );

    session = {
      ...baseSession(fixtureA),
      status: 'complete',
      payment_status: 'unpaid',
    };
    const failedComplete = await runWebhook(
      fixtureA,
      `evt_g_failed_${fixtureA.run}`,
      'checkout.session.async_payment_failed'
    );
    assert.equal(failedComplete.body.status, 'released');
    orderA = await prisma.order.findUniqueOrThrow({ where: { id: fixtureA.order.id } });
    attemptA = await prisma.paymentAttempt.findUniqueOrThrow({ where: { id: fixtureA.attempt.id } });
    reservationA = await prisma.inventoryReservation.findUniqueOrThrow({ where: { id: fixtureA.reservation.id } });
    assert.equal(orderA.status, 'FAILED');
    assert.equal(attemptA.status, 'FAILED');
    assert.equal(reservationA.status, 'RELEASED');
    assert.equal(
      (await prisma.product.findUniqueOrThrow({ where: { id: fixtureA.product.id } })).stock,
      stockBefore + fixtureA.reservation.quantity
    );

    // A late paid Session for the released order must not mark it PAID or
    // touch stock again; it goes to review.
    paymentIntent = {
      id: `pi_g_${fixtureA.run}`,
      status: 'succeeded',
      amount: 10000,
      amount_received: 10000,
      currency: 'usd',
      livemode: false,
      metadata: {
        orderId: fixtureA.orderNumber,
        orderNumber: fixtureA.orderNumber,
        orderDbId: fixtureA.order.id,
        attemptId: fixtureA.attempt.id,
      },
    };
    session = {
      ...baseSession(fixtureA),
      status: 'complete',
      payment_status: 'paid',
      payment_intent: paymentIntent.id,
    };
    const latePaid = await runWebhook(
      fixtureA,
      `evt_g_latepaid_${fixtureA.run}`,
      'checkout.session.completed'
    );
    assert.equal(latePaid.body.status, 'needs_review');
    assert.equal(latePaid.body.reason, 'PAYMENT_VERIFICATION_ORDER_CLOSED');
    orderA = await prisma.order.findUniqueOrThrow({ where: { id: fixtureA.order.id } });
    assert.equal(orderA.paymentStatus, 'PENDING');
    assert.equal(orderA.status, 'FAILED');
    assert.equal(
      (await prisma.product.findUniqueOrThrow({ where: { id: fixtureA.product.id } })).stock,
      stockBefore + fixtureA.reservation.quantity
    );

    const duplicate = await runWebhook(
      fixtureA,
      `evt_g_failed_${fixtureA.run}`,
      'checkout.session.async_payment_failed'
    );
    assert.equal(duplicate.body.status, 'processed');
    assert.equal(
      (await prisma.product.findUniqueOrThrow({ where: { id: fixtureA.product.id } })).stock,
      stockBefore + fixtureA.reservation.quantity
    );

    // Expired Session releases once; duplicate and out-of-order release events
    // must not restore stock again.
    const stockBeforeB = (await prisma.product.findUniqueOrThrow({ where: { id: fixtureB.product.id } })).stock;
    session = {
      ...baseSession(fixtureB),
      status: 'expired',
      payment_status: 'unpaid',
    };
    const expired = await runWebhook(
      fixtureB,
      `evt_g_expired_${fixtureB.run}`,
      'checkout.session.expired'
    );
    assert.equal(expired.body.status, 'released');
    const stockAfterExpired = (await prisma.product.findUniqueOrThrow({ where: { id: fixtureB.product.id } })).stock;
    assert.equal(stockAfterExpired, stockBeforeB + fixtureB.reservation.quantity);
    const duplicateExpired = await runWebhook(
      fixtureB,
      `evt_g_expired_second_${fixtureB.run}`,
      'checkout.session.expired'
    );
    assert.equal(duplicateExpired.body.status, 'already_closed');
    const asyncAfterRelease = await runWebhook(
      fixtureB,
      `evt_g_async_late_${fixtureB.run}`,
      'checkout.session.async_payment_failed'
    );
    assert.equal(asyncAfterRelease.body.status, 'already_closed');
    assert.equal(
      (await prisma.product.findUniqueOrThrow({ where: { id: fixtureB.product.id } })).stock,
      stockAfterExpired
    );
    const reservationB = await prisma.inventoryReservation.findUniqueOrThrow({
      where: { id: fixtureB.reservation.id },
    });
    assert.equal(reservationB.status, 'RELEASED');
  } finally {
    if (eventIds.length > 0) {
      await prisma.webhookEvent.deleteMany({ where: { eventId: { in: eventIds } } });
    }
    if (fixtureA) await cleanupFixture(prisma, fixtureA);
    if (fixtureB) await cleanupFixture(prisma, fixtureB);
    await prisma.$disconnect();
  }
});

test('DB-H: concurrent dead-letter requeues and outbox claims do not duplicate work', { skip }, async () => {
  const prisma = await makePrisma();
  const createPrismaOperationalRepository = await loadExport(
    '../src/lib/operational-repository',
    'createPrismaOperationalRepository'
  );
  const createPrismaOutboxRepository = await loadExport(
    '../src/lib/payment-outbox-repository',
    'createPrismaOutboxRepository'
  );
  let fixture: Awaited<ReturnType<typeof createPaidFixture>> | null = null;
  try {
    fixture = await createPaidFixture(prisma);
    for (let index = 1; index <= 5; index += 1) {
      await prisma.outboxMessage.create({
        data: {
          orderId: fixture.order.id,
          type: `AUDIT_DEAD_${index}`,
          dedupeKey: `audit-dead-${fixture.run}-${index}`,
          status: 'DEAD_LETTER',
          attempts: 5,
          leaseToken: 'stale-token',
          leaseExpiresAt: NOW,
          lastError: 'dead',
          createdAt: new Date(NOW.getTime() + index),
        },
      });
    }
    const operational = createPrismaOperationalRepository(prisma as any);
    const requeueNow = new Date(NOW.getTime() + 10_000);
    const requeueResults = await Promise.all([
      operational.requeueDeadLetterOutbox({ limit: 3, now: requeueNow }),
      operational.requeueDeadLetterOutbox({ limit: 3, now: requeueNow }),
    ]);
    assert.ok(requeueResults.every((count: number) => count <= 3));
    assert.equal(
      requeueResults.reduce((sum: number, count: number) => sum + count, 0),
      5,
      'each dead-letter row is requeued exactly once across concurrent callers'
    );
    const requeued = await prisma.outboxMessage.findMany({
      where: { orderId: fixture.order.id, type: { startsWith: 'AUDIT_DEAD_' } },
    });
    assert.equal(requeued.length, 5);
    for (const row of requeued) {
      assert.equal(row.status, 'PENDING');
      assert.equal(row.attempts, 0);
      assert.equal(row.leaseToken, null);
      assert.equal(row.leaseExpiresAt, null);
    }

    for (let index = 1; index <= 4; index += 1) {
      await prisma.outboxMessage.create({
        data: {
          orderId: fixture.order.id,
          type: `AUDIT_CLAIM_${index}`,
          dedupeKey: `audit-claim-${fixture.run}-${index}`,
          status: 'PENDING',
          nextAttemptAt: NOW,
          createdAt: new Date(NOW.getTime() + 100 + index),
        },
      });
    }
    const outbox = createPrismaOutboxRepository(prisma as any);
    const claimNow = new Date(NOW.getTime() + 20_000);
    const [claimsA, claimsB] = await Promise.all([
      outbox.claimDue({ now: claimNow, limit: 10, leaseMs: 60_000 }),
      outbox.claimDue({ now: claimNow, limit: 10, leaseMs: 60_000 }),
    ]);
    const claimed = [...claimsA, ...claimsB];
    const claimedIds = claimed.map((message: any) => message.id);
    assert.equal(new Set(claimedIds).size, claimedIds.length, 'no row is claimed by two workers');
    assert.equal(claimedIds.length, 9, 'all nine due rows are claimed once');
    for (const message of claimed) {
      assert.ok(message.leaseToken);
    }
  } finally {
    if (fixture) await cleanupFixture(prisma, fixture);
    await prisma.$disconnect();
  }
});
