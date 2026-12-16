import test from 'node:test';
import assert from 'node:assert/strict';

import {
  validateAdminFulfillmentTransition,
} from '../src/lib/order-transition-policy';
import {
  applyAdminFulfillmentTransition,
} from '../src/lib/order-transition-service';
import {
  consumeReservationsInTransaction,
  cancelUnpaidOrderInTransaction,
  releaseUnpaidOrderInTransaction,
} from '../src/lib/order-recovery-core';

function orderFixture(overrides: Record<string, any> = {}) {
  return {
    id: 'order_1',
    orderNumber: 'ZKR-1',
    userId: 'user_1',
    status: 'CONFIRMED',
    paymentStatus: 'PAID',
    ...overrides,
  };
}

function fakeAdminTx(order: any) {
  const updates: any[] = [];
  const transitions: any[] = [];
  return {
    order: {
      async findUnique() {
        return order;
      },
      async updateMany(input: any) {
        updates.push(input);
        if (
          input.where.status !== order.status ||
          input.where.paymentStatus !== order.paymentStatus
        ) {
          return { count: 0 };
        }
        order = { ...order, ...input.data };
        return { count: 1 };
      },
    },
    orderTransition: {
      async create(input: any) {
        transitions.push(input.data);
        return input.data;
      },
    },
    updates,
    transitions,
  };
}

test('M4 admin fulfillment policy only allows forward fulfillment transitions for paid orders', () => {
  assert.deepEqual(
    validateAdminFulfillmentTransition(
      { status: 'CONFIRMED', paymentStatus: 'PAID' },
      'PROCESSING'
    ),
    { ok: true }
  );
  assert.deepEqual(
    validateAdminFulfillmentTransition(
      { status: 'PROCESSING', paymentStatus: 'PARTIALLY_REFUNDED' },
      'SHIPPED'
    ),
    { ok: true }
  );
  assert.deepEqual(
    validateAdminFulfillmentTransition(
      { status: 'SHIPPED', paymentStatus: 'PAID' },
      'DELIVERED'
    ),
    { ok: true }
  );
  assert.equal(
    validateAdminFulfillmentTransition(
      { status: 'PENDING', paymentStatus: 'PAID' },
      'SHIPPED'
    ).ok,
    false
  );
  assert.equal(
    validateAdminFulfillmentTransition(
      { status: 'CONFIRMED', paymentStatus: 'PENDING' },
      'PROCESSING'
    ).ok,
    false
  );
  assert.equal(
    validateAdminFulfillmentTransition(
      { status: 'REFUNDED', paymentStatus: 'REFUNDED' },
      'DELIVERED'
    ).ok,
    false
  );
  assert.equal(
    validateAdminFulfillmentTransition(
      { status: 'CONFIRMED', paymentStatus: 'PAID' },
      'REFUNDED'
    ).ok,
    false
  );
});

test('M4 admin transition updates with guards and writes actor audit transition', async () => {
  const order = orderFixture();
  const tx = fakeAdminTx(order);
  const result = await applyAdminFulfillmentTransition(tx, {
    orderNumber: 'ZKR-1',
    nextStatus: 'PROCESSING',
    actorUserId: 'admin_1',
    actorRole: 'ADMIN',
    reason: 'packing',
    now: new Date('2026-12-16T12:00:00.000Z'),
  });

  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.order.status, 'PROCESSING');
  assert.equal(tx.updates.length, 1);
  assert.equal(tx.updates[0].where.status, 'CONFIRMED');
  assert.equal(tx.updates[0].where.paymentStatus, 'PAID');
  assert.equal(tx.transitions.length, 1);
  assert.equal(tx.transitions[0].actorType, 'user');
  assert.equal(tx.transitions[0].actorUserId, 'admin_1');
  assert.equal(tx.transitions[0].action, 'FULFILLMENT_STATUS_UPDATED');
  assert.equal(tx.transitions[0].source, 'admin');
});

test('M4 admin transition rejects refunded, unpaid and invalid transitions without updating', async () => {
  for (const [fixture, nextStatus, code] of [
    [orderFixture({ status: 'CONFIRMED', paymentStatus: 'PENDING' }), 'PROCESSING', 'not_paid'],
    [orderFixture({ status: 'CANCELLED', paymentStatus: 'PAID' }), 'PROCESSING', 'closed'],
    [orderFixture({ status: 'CONFIRMED', paymentStatus: 'PAID' }), 'REFUNDED', 'invalid_status'],
    [orderFixture({ status: 'PROCESSING', paymentStatus: 'PAID' }), 'PROCESSING', 'conflict'],
  ] as const) {
    const tx = fakeAdminTx(fixture);
    const result = await applyAdminFulfillmentTransition(tx, {
      orderNumber: 'ZKR-1',
      nextStatus,
      actorUserId: 'admin_1',
      actorRole: 'ADMIN',
    });
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.code, code);
    assert.equal(tx.updates.length, 0);
    assert.equal(tx.transitions.length, 0);
  }
});

test('M4 reservation consumption is guarded by RESERVED status', async () => {
  const calls: any[] = [];
  const tx = {
    inventoryReservation: {
      async updateMany(input: any) {
        calls.push(input);
        return { count: 2 };
      },
    },
  };
  const result = await consumeReservationsInTransaction(tx, 'order_1');
  assert.equal(result.count, 2);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].where.orderId, 'order_1');
  assert.equal(calls[0].where.status, 'RESERVED');
  assert.equal(calls[0].data.status, 'CONSUMED');
});

test('M4 guarded release and owner cancellation cannot double-restore stock', async () => {
  const order = {
    ...orderFixture({ status: 'PENDING', paymentStatus: 'PENDING' }),
    items: [{ productId: 'p1', variantId: null, quantity: 2 }],
  };
  let stock = 10;
  let status = 'PENDING';
  const stockCalls: any[] = [];
  const attempts: any[] = [];
  const tx = {
    order: {
      async findUnique() {
        return { ...order, status };
      },
      async updateMany(input: any) {
        const guard = input.where.status;
        if (typeof guard === 'string') {
          if (guard !== status) return { count: 0 };
        } else if (guard?.notIn && guard.notIn.includes(status)) {
          return { count: 0 };
        }
        status = input.data.status;
        return { count: 1 };
      },
    },
    inventoryReservation: {
      async updateMany() {
        return { count: 0 };
      },
    },
    product: {
      async updateMany(input: any) {
        stockCalls.push(input);
        stock += input.data.stock.increment;
        return { count: 1 };
      },
    },
    paymentAttempt: {
      async updateMany(input: any) {
        attempts.push(input);
        return { count: 1 };
      },
    },
  };

  const first = await releaseUnpaidOrderInTransaction(tx, 'ZKR-1', {
    attemptStatus: 'EXPIRED',
    failureCode: 'SESSION_EXPIRED',
  });
  const second = await releaseUnpaidOrderInTransaction(tx, 'ZKR-1', {
    attemptStatus: 'EXPIRED',
    failureCode: 'SESSION_EXPIRED',
  });
  assert.equal(first, true);
  assert.equal(second, false);
  assert.equal(stockCalls.length, 1);
  assert.equal(stock, 12);
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].data.activeSlot, null);
});

test('M4 owner cancellation transitions active attempt and blocks paid orders', async () => {
  const order = {
    ...orderFixture({
      status: 'PENDING',
      paymentStatus: 'PENDING',
    }),
    items: [{ productId: 'p1', variantId: null, quantity: 1 }],
    inventoryReservations: [],
  };
  const attempts: any[] = [];
  const tx = {
    order: {
      async findUnique() {
        return order;
      },
      async updateMany() {
        order.status = 'CANCELLED';
        return { count: 1 };
      },
    },
    inventoryReservation: { async updateMany() { return { count: 0 }; } },
    product: { async updateMany() { return { count: 1 }; } },
    paymentAttempt: {
      async updateMany(input: any) {
        attempts.push(input);
        return { count: 1 };
      },
    },
  };

  const result = await cancelUnpaidOrderInTransaction(tx, 'ZKR-1', 'user_1');
  assert.equal(result, 'cancelled');
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].data.status, 'CANCELLED');
  assert.equal(attempts[0].data.activeSlot, null);

  const paid = await cancelUnpaidOrderInTransaction(
    {
      ...tx,
      order: {
        async findUnique() {
          return orderFixture({ paymentStatus: 'PAID' });
        },
      },
    },
    'ZKR-1',
    'user_1'
  );
  assert.equal(paid, 'paid');
});
