import test from 'node:test';
import assert from 'node:assert/strict';
import { PrismaClient } from '@prisma/client';

import { connectWithRetry } from './db-connect';
import {
  cancelUnpaidOrderForUser,
  releaseUnpaidOrder,
} from '../src/lib/order-recovery';

/**
 * Order cancellation and stock-recovery tests against the real database.
 * They create temporary products, variants, orders and one user, and delete
 * them afterwards. Nothing existing is modified.
 */

const databaseUrl = process.env.DATABASE_URL;
const skip = databaseUrl
  ? false
  : 'DATABASE_URL is not configured; order safety tests skipped.';

const run = `order-safety-${Date.now()}`;
const email = `${run}@example.invalid`;
const productSku = `order-test-${run}`;
const productSlug = productSku.toLowerCase();
const variantSku = `order-test-variant-${run}`;

test('cancellation and recovery restore variant and product stock once', { skip }, async () => {
  const prisma = new PrismaClient();
  let userId = '';
  let productId = '';
  let variantId = '';
  const orderIds: string[] = [];

  const snapshot = async () => {
    const [users, products, variants, orders, orderItems] = await Promise.all([
      prisma.user.count(),
      prisma.product.count(),
      prisma.productVariant.count(),
      prisma.order.count(),
      prisma.orderItem.count(),
    ]);
    return { users, products, variants, orders, orderItems };
  };

  const productStock = async () =>
    (await prisma.product.findUniqueOrThrow({ where: { id: productId } }))
      .stock;
  const variantStock = async () =>
    (await prisma.productVariant.findUniqueOrThrow({ where: { id: variantId } }))
      .stock;

  // Creates an order and reserves its stock the same way checkout does.
  const reservedOrder = async (opts: {
    label: string;
    productQty: number;
    variantQty: number;
    paymentStatus: 'PENDING' | 'PAID';
    status: 'PENDING' | 'CONFIRMED';
  }) => {
    return prisma.$transaction(async (tx) => {
      if (opts.productQty > 0) {
        const updated = await tx.product.updateMany({
          where: { id: productId, stock: { gte: opts.productQty } },
          data: { stock: { decrement: opts.productQty } },
        });
        assert.equal(updated.count, 1, 'product reservation fixture');
      }

      if (opts.variantQty > 0) {
        const updated = await tx.productVariant.updateMany({
          where: { id: variantId, stock: { gte: opts.variantQty } },
          data: { stock: { decrement: opts.variantQty } },
        });
        assert.equal(updated.count, 1, 'variant reservation fixture');
      }

      const items = [];
      if (opts.productQty > 0) {
        items.push({
          productId,
          variantId: null,
          name: 'Order Safety Test Product',
          sku: productSku,
          quantity: opts.productQty,
          price: 10,
          total: 10 * opts.productQty,
        });
      }
      if (opts.variantQty > 0) {
        items.push({
          productId,
          variantId,
          name: 'Order Safety Test Product — Variant',
          sku: variantSku,
          quantity: opts.variantQty,
          price: 12,
          total: 12 * opts.variantQty,
        });
      }

      const order = await tx.order.create({
        data: {
          orderNumber: `${run}-${opts.label}`,
          userId,
          paymentMethod: 'card',
          paymentStatus: opts.paymentStatus,
          status: opts.status,
          subtotal: 50,
          tax: 0,
          shipping: 0,
          discount: 0,
          total: 50,
          shippingAddress: {
            fullName: 'Order Safety Test',
            address: '1 Test Street',
            city: 'Test City',
            postalCode: '00000',
          },
          items: { create: items },
        },
      });

      orderIds.push(order.id);
      return order;
    });
  };

  let before: Awaited<ReturnType<typeof snapshot>> | null = null;

  try {
    await connectWithRetry(prisma);
    before = await snapshot();

    const category = await prisma.category.findFirst({ select: { id: true } });
    assert.ok(category, 'at least one category is required');

    const user = await prisma.user.create({
      data: { email, name: 'Order Safety Test', emailVerified: new Date() },
    });
    userId = user.id;

    const product = await prisma.product.create({
      data: {
        name: 'Order Safety Test Product',
        slug: productSlug,
        sku: productSku,
        price: 10,
        stock: 10,
        categoryId: category!.id,
      },
    });
    productId = product.id;

    const variant = await prisma.productVariant.create({
      data: {
        name: 'Variant',
        sku: variantSku,
        price: 12,
        stock: 5,
        attributes: {},
        productId,
      },
    });
    variantId = variant.id;

    // ── Cancelling an unpaid pending order ──────────────────────────────
    const pending = await reservedOrder({
      label: 'pending',
      productQty: 2,
      variantQty: 3,
      paymentStatus: 'PENDING',
      status: 'PENDING',
    });
    assert.equal(await productStock(), 8);
    assert.equal(await variantStock(), 2);

    // Another user cannot cancel it.
    assert.equal(
      await cancelUnpaidOrderForUser(pending.orderNumber, 'another-user'),
      'not_found'
    );
    assert.equal(await productStock(), 8);
    assert.equal(await variantStock(), 2);

    assert.equal(
      await cancelUnpaidOrderForUser(pending.orderNumber, userId),
      'cancelled'
    );
    assert.equal(await productStock(), 10);
    assert.equal(await variantStock(), 5);

    let stored = await prisma.order.findUniqueOrThrow({
      where: { id: pending.id },
    });
    assert.equal(stored.status, 'CANCELLED');
    assert.equal(stored.paymentStatus, 'PENDING');

    // A second cancellation restores nothing.
    assert.equal(
      await cancelUnpaidOrderForUser(pending.orderNumber, userId),
      'not_cancellable'
    );
    assert.equal(await productStock(), 10);
    assert.equal(await variantStock(), 5);

    // Recovery of an already cancelled order restores nothing.
    assert.equal(await releaseUnpaidOrder(pending.orderNumber), false);
    assert.equal(await productStock(), 10);
    assert.equal(await variantStock(), 5);

    // ── Cancelling a paid order is refused ──────────────────────────────
    const paid = await reservedOrder({
      label: 'paid',
      productQty: 1,
      variantQty: 1,
      paymentStatus: 'PAID',
      status: 'CONFIRMED',
    });
    assert.equal(await productStock(), 9);
    assert.equal(await variantStock(), 4);

    assert.equal(
      await cancelUnpaidOrderForUser(paid.orderNumber, userId),
      'paid'
    );
    stored = await prisma.order.findUniqueOrThrow({ where: { id: paid.id } });
    assert.equal(stored.status, 'CONFIRMED');
    assert.equal(stored.paymentStatus, 'PAID');
    assert.equal(await productStock(), 9);
    assert.equal(await variantStock(), 4);

    // A paid order is never released by the unpaid-release path either.
    assert.equal(await releaseUnpaidOrder(paid.orderNumber), false);
    assert.equal(await productStock(), 9);
    assert.equal(await variantStock(), 4);

    // ── Session-creation failure recovery ───────────────────────────────
    const failed = await reservedOrder({
      label: 'failed',
      productQty: 2,
      variantQty: 1,
      paymentStatus: 'PENDING',
      status: 'PENDING',
    });
    assert.equal(await productStock(), 7);
    assert.equal(await variantStock(), 3);

    assert.equal(await releaseUnpaidOrder(failed.orderNumber), true);
    stored = await prisma.order.findUniqueOrThrow({
      where: { id: failed.id },
    });
    assert.equal(stored.status, 'FAILED');
    assert.equal(stored.paymentStatus, 'PENDING');
    assert.equal(await productStock(), 9);
    assert.equal(await variantStock(), 4);

    // A retry or duplicate recovery restores nothing twice.
    assert.equal(await releaseUnpaidOrder(failed.orderNumber), false);
    assert.equal(await productStock(), 9);
    assert.equal(await variantStock(), 4);
  } finally {
    if (orderIds.length > 0) {
      await prisma.order.deleteMany({ where: { id: { in: orderIds } } });
    }
    if (variantId) {
      await prisma.productVariant.deleteMany({ where: { id: variantId } });
    }
    if (productId) {
      await prisma.product.deleteMany({ where: { id: productId } });
    }
    if (userId) {
      await prisma.user.deleteMany({ where: { id: userId } });
    }
    const after = await snapshot();
    await prisma.$disconnect();
    if (before) {
      assert.deepEqual(after, before, 'database state after cleanup');
    }
  }
});
