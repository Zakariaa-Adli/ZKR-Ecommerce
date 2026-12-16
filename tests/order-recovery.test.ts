import test from 'node:test';
import assert from 'node:assert/strict';

import {
  cancelUnpaidOrderInTransaction,
  releaseUnpaidOrderInTransaction,
} from '../src/lib/order-recovery-core';

type OrderState = {
  id: string;
  orderNumber: string;
  userId: string;
  status: string;
  paymentStatus: string;
  items: Array<{
    productId: string;
    variantId: string | null;
    quantity: number;
  }>;
  inventoryReservations: Array<{
    id: string;
    productId: string;
    variantId: string | null;
    quantity: number;
    status: string;
    releasedAt?: Date | null;
  }>;
};

function createFakeTx(order: OrderState, stock = 8) {
  const calls: string[] = [];
  const attempts = [
    { id: 'attempt-1', status: 'CREATING', activeSlot: 'cart-1' },
  ];
  let productStock = stock;

  const tx = {
    order: {
      async findUnique() {
        return {
          ...order,
          items: order.items.map((item) => ({ ...item })),
          inventoryReservations: order.inventoryReservations.map((item) => ({
            ...item,
          })),
        };
      },
      async updateMany(args: any) {
        calls.push('order.updateMany');
        const statusNotIn = args.where.status?.notIn ?? [];
        if (
          order.paymentStatus !== args.where.paymentStatus ||
          statusNotIn.includes(order.status)
        ) {
          return { count: 0 };
        }
        order.status = args.data.status;
        return { count: 1 };
      },
    },
    paymentAttempt: {
      async updateMany(args: any) {
        calls.push('paymentAttempt.updateMany');
        let count = 0;
        for (const attempt of attempts) {
          if (
            args.where.status.in.includes(attempt.status) &&
            attempt.activeSlot
          ) {
            attempt.status = args.data.status;
            attempt.activeSlot = args.data.activeSlot;
            count += 1;
          }
        }
        return { count };
      },
    },
    inventoryReservation: {
      async updateMany(args: any) {
        calls.push('inventoryReservation.updateMany');
        let count = 0;
        for (const reservation of order.inventoryReservations) {
          if (
            reservation.id === args.where.id &&
            reservation.status === args.where.status
          ) {
            reservation.status = args.data.status;
            reservation.releasedAt = args.data.releasedAt;
            count += 1;
          }
        }
        return { count };
      },
    },
    product: {
      async updateMany(args: any) {
        calls.push('product.updateMany');
        productStock += args.data.stock.increment;
        return { count: 1 };
      },
    },
    productVariant: {
      async updateMany() {
        calls.push('productVariant.updateMany');
        return { count: 1 };
      },
    },
  };

  return {
    tx: tx as any,
    calls,
    attempts,
    getStock: () => productStock,
  };
}

function pendingOrder(overrides: Partial<OrderState> = {}): OrderState {
  return {
    id: 'order-1',
    orderNumber: 'ZKR-1',
    userId: 'user-1',
    status: 'PENDING',
    paymentStatus: 'PENDING',
    items: [{ productId: 'p1', variantId: null, quantity: 2 }],
    inventoryReservations: [
      {
        id: 'reservation-1',
        productId: 'p1',
        variantId: null,
        quantity: 2,
        status: 'RESERVED',
      },
    ],
    ...overrides,
  };
}

test('M2.1 atomic release closes active attempts and releases reservation stock once', async () => {
  const order = pendingOrder();
  const fake = createFakeTx(order);

  const released = await releaseUnpaidOrderInTransaction(
    fake.tx,
    order.orderNumber,
    { attemptStatus: 'FAILED', failureCode: 'ORDER_RELEASED' }
  );
  assert.equal(released, true);
  assert.equal(order.status, 'FAILED');
  assert.equal(fake.getStock(), 10);
  assert.equal(order.inventoryReservations[0].status, 'RELEASED');
  assert.equal(fake.attempts[0].status, 'FAILED');
  assert.equal(fake.attempts[0].activeSlot, null);

  const repeated = await releaseUnpaidOrderInTransaction(
    fake.tx,
    order.orderNumber,
    { attemptStatus: 'FAILED' }
  );
  assert.equal(repeated, false);
  assert.equal(fake.getStock(), 10);
});

test('M2.1 owner cancellation closes active attempts and restores stock once', async () => {
  const order = pendingOrder();
  const fake = createFakeTx(order);

  const result = await cancelUnpaidOrderInTransaction(
    fake.tx,
    order.orderNumber,
    'user-1'
  );
  assert.equal(result, 'cancelled');
  assert.equal(order.status, 'CANCELLED');
  assert.equal(fake.getStock(), 10);
  assert.equal(order.inventoryReservations[0].status, 'RELEASED');
  assert.equal(fake.attempts[0].status, 'CANCELLED');
  assert.equal(fake.attempts[0].activeSlot, null);

  const repeated = await cancelUnpaidOrderInTransaction(
    fake.tx,
    order.orderNumber,
    'user-1'
  );
  assert.equal(repeated, 'not_cancellable');
  assert.equal(fake.getStock(), 10);
});

test('M2.1 paid order cancellation still refuses to change payment state', async () => {
  const order = pendingOrder({
    paymentStatus: 'PAID',
    status: 'CONFIRMED',
  });
  const fake = createFakeTx(order);

  const result = await cancelUnpaidOrderInTransaction(
    fake.tx,
    order.orderNumber,
    'user-1'
  );
  assert.equal(result, 'paid');
  assert.equal(order.status, 'CONFIRMED');
  assert.equal(order.paymentStatus, 'PAID');
  assert.equal(fake.getStock(), 8);
  assert.equal(fake.attempts[0].status, 'CREATING');
});
