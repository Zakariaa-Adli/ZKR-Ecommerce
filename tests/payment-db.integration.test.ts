import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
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

function makePrisma() {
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
  const prisma = makePrisma();
  const { confirmPaidInTransaction } = await import('../src/lib/payment-confirm-core');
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
  const prisma = makePrisma();
  const { createPrismaRefundRepository } = await import('../src/lib/refund-repository');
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
  const prisma = makePrisma();
  const { createPrismaRefundRepository } = await import('../src/lib/refund-repository');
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
  } finally {
    if (fixture) await cleanupFixture(prisma, fixture);
    await prisma.$disconnect();
  }
});
