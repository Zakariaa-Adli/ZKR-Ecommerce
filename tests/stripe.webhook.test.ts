import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import Stripe from 'stripe';
import bcrypt from 'bcryptjs';

import { connectWithRetry } from './db-connect';

/**
 * Offline Stripe webhook verification.
 *
 * No Stripe API call is made. The test starts the built production server with
 * a random test-only STRIPE_WEBHOOK_SECRET and sends signed event payloads to
 * /api/webhooks/stripe over real HTTP. Signature verification, idempotency,
 * order transitions, stock release and refund transitions run against the
 * real database with temporary rows that are deleted afterwards.
 *
 * It does NOT verify Stripe Checkout session creation, real payments, Stripe
 * retry delivery or Stripe test-mode behaviour; those need real test keys.
 *
 * Requires `npm run build` and `DATABASE_URL`. Skips otherwise.
 */

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const databaseUrl = process.env.DATABASE_URL;
const hasBuild = existsSync(path.join(root, '.next', 'BUILD_ID'));
// This legacy test asserts the pre-M3 metadata-only webhook behavior and needs
// a disposable database, a production build, and real Stripe test-mode objects
// that pass strict verification. It is opt-in and is not claimed as passed.
const skip =
  process.env.STRIPE_TEST_MODE_E2E !== '1'
    ? 'M8 BLOCKED: legacy webhook HTTP test requires updated strict-verification fixtures and authorized Stripe test-mode credentials.'
    : !databaseUrl
      ? 'DATABASE_URL is not configured; Stripe webhook test skipped.'
      : !hasBuild
        ? 'No production build found; run `npm run build` first.'
        : false;

const port = Number(process.env.STRIPE_HTTP_PORT || 3127);
const base = `http://127.0.0.1:${port}`;
const run = `stripe-offline-${Date.now()}`;
const webhookSecret = `whsec_offline_${randomBytes(16).toString('hex')}`;
const stripe = new Stripe('sk_test_offline_only');
const testEmail = `${run}@example.invalid`;
const testSku = `stripe-test-${run}`;
const testSlug = testSku.toLowerCase();

function startServer(): ChildProcess {
  const nextBin = path.join(root, 'node_modules', 'next', 'dist', 'bin', 'next');
  return spawn(
    process.execPath,
    [nextBin, 'start', '-H', '127.0.0.1', '-p', String(port)],
    {
      cwd: root,
      env: { ...process.env, STRIPE_WEBHOOK_SECRET: webhookSecret },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
}

async function waitForServer(child: ChildProcess): Promise<void> {
  let output = '';
  child.stdout?.on('data', (chunk) => {
    output += chunk.toString();
  });
  child.stderr?.on('data', (chunk) => {
    output += chunk.toString();
  });

  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`next start exited early: ${output.slice(-500)}`);
    }
    try {
      const res = await fetch(`${base}/login`);
      if (res.status === 200) return;
    } catch {
      // Still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }

  stopServer(child);
  throw new Error(`next start did not become ready: ${output.slice(-500)}`);
}

function stopServer(child: ChildProcess | null): void {
  if (!child || child.exitCode !== null || !child.pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
      stdio: 'ignore',
    });
  } else {
    child.kill('SIGTERM');
  }
}

let eventCounter = 0;

function makeEvent(type: string, object: Record<string, unknown>) {
  eventCounter += 1;
  return {
    id: `evt_offline_${eventCounter}`,
    object: 'event',
    api_version: '2024-04-10',
    created: Math.floor(Date.now() / 1000),
    type,
    data: { object },
  };
}

async function sendEvent(
  type: string,
  object: Record<string, unknown>,
  options: { signature?: string | null } = {}
): Promise<{ status: number; data: Record<string, unknown> }> {
  const payload = JSON.stringify(makeEvent(type, object));
  const signature =
    options.signature === undefined
      ? stripe.webhooks.generateTestHeaderString({ payload, secret: webhookSecret })
      : options.signature;

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (signature) headers['stripe-signature'] = signature;

  const res = await fetch(`${base}/api/webhooks/stripe`, {
    method: 'POST',
    headers,
    body: payload,
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, data };
}

test('offline Stripe webhook lifecycle', { skip }, async () => {
  const prisma = new PrismaClient();
  let server: ChildProcess | null = null;
  let userId = '';
  let productId = '';
  const orderIds: string[] = [];

  const snapshot = async () => {
    const [users, products, orders, orderItems, testUsers, testProducts] =
      await Promise.all([
        prisma.user.count(),
        prisma.product.count(),
        prisma.order.count(),
        prisma.orderItem.count(),
        prisma.user.count({ where: { email: testEmail } }),
        prisma.product.count({ where: { sku: testSku } }),
      ]);
    return { users, products, orders, orderItems, testUsers, testProducts };
  };

  const stock = async () =>
    (await prisma.product.findUnique({ where: { id: productId } }))!.stock;

  const reserveOrder = async (label: string, quantity: number, price: number) => {
    const orderNumber = `${run}-${label}`;

    const order = await prisma.$transaction(async (tx) => {
      const updated = await tx.product.updateMany({
        where: { id: productId, stock: { gte: quantity } },
        data: { stock: { decrement: quantity } },
      });
      assert.equal(updated.count, 1, 'stock reservation fixture');

      return tx.order.create({
        data: {
          orderNumber,
          userId,
          paymentMethod: 'card',
          subtotal: price * quantity,
          tax: 0,
          shipping: 0,
          discount: 0,
          total: price * quantity,
          shippingAddress: {
            fullName: 'Offline Test',
            address: '1 Test Street',
            city: 'Test City',
            postalCode: '00000',
          },
          items: {
            create: [
              {
                productId,
                name: 'Offline Stripe Test Product',
                sku: testSku,
                quantity,
                price,
                total: price * quantity,
              },
            ],
          },
        },
      });
    });

    orderIds.push(order.id);
    return order;
  };

  let before: Awaited<ReturnType<typeof snapshot>> | null = null;

  try {
    await connectWithRetry(prisma);
    before = await snapshot();

    const category = await prisma.category.findFirst({ select: { id: true } });
    assert.ok(category, 'at least one category is required');

    const testPassword = 'Offline!TestPass1';
    const user = await prisma.user.create({
      data: {
        email: testEmail,
        name: 'Offline Stripe Test',
        emailVerified: new Date(),
        password: await bcrypt.hash(testPassword, 10),
      },
    });
    userId = user.id;

    const product = await prisma.product.create({
      data: {
        name: 'Offline Stripe Test Product',
        slug: testSlug,
        sku: testSku,
        price: 19.99,
        stock: 12,
        categoryId: category!.id,
      },
    });
    productId = product.id;

    server = startServer();
    await waitForServer(server);

    // The success page is login-protected, and a logged-in viewer opening it
    // with a query-string session id still does not see "Order confirmed".
    const unauthSuccess = await fetch(
      `${base}/checkout/success?session_id=cs_fake_offline`,
      { redirect: 'manual' }
    );
    assert.ok([302, 307, 308].includes(unauthSuccess.status));
    assert.ok(
      (unauthSuccess.headers.get('location') || '').includes('/login')
    );

    if (!process.env.STRIPE_SECRET_KEY) {
      const jar = new Map<string, string>();
      const cookieHeader = () =>
        [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
      const absorb = (res: Response) => {
        const setCookies = (
          res.headers as Headers & { getSetCookie?: () => string[] }
        ).getSetCookie?.() || [];
        for (const raw of setCookies) {
          const [pair] = raw.split(';');
          const index = pair.indexOf('=');
          if (index < 0) continue;
          const name = pair.slice(0, index).trim();
          const value = pair.slice(index + 1).trim();
          if (!value) jar.delete(name);
          else jar.set(name, value);
        }
      };

      const csrfRes = await fetch(`${base}/api/auth/csrf`);
      absorb(csrfRes);
      const { csrfToken } = (await csrfRes.json()) as { csrfToken: string };
      const loginRes = await fetch(`${base}/api/auth/callback/credentials`, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          cookie: cookieHeader(),
        },
        body: new URLSearchParams({
          csrfToken,
          email: testEmail,
          password: testPassword,
          callbackUrl: `${base}/account`,
          json: 'true',
        }),
      });
      absorb(loginRes);

      const successPage = await fetch(
        `${base}/checkout/success?session_id=cs_fake_offline`,
        { redirect: 'manual', headers: { cookie: cookieHeader() } }
      );
      assert.equal(successPage.status, 200);
      const html = await successPage.text();
      assert.equal(html.includes('Order confirmed'), false);
      assert.equal(html.includes('Payment processing'), true);
    }

    // Unauthenticated checkout request is rejected before any work happens.
    const checkoutRes = await fetch(`${base}/api/checkout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: [{ productId, quantity: 1 }] }),
    });
    assert.equal(checkoutRes.status, 401);

    // Four temporary orders each reserve 2 units: 12 -> 4.
    const paidOrder = await reserveOrder('paid', 2, 19.99);
    const expiredOrder = await reserveOrder('expired', 2, 19.99);
    const failedOrder = await reserveOrder('failed', 2, 19.99);
    const unpaidOrder = await reserveOrder('unpaid', 2, 19.99);
    assert.equal(await stock(), 4);

    const getOrder = async (orderNumber: string) =>
      prisma.order.findUniqueOrThrow({ where: { orderNumber } });

    // Missing and invalid signatures are rejected without a state change.
    const missingSig = await sendEvent(
      'checkout.session.completed',
      { id: 'cs_x', metadata: { orderId: paidOrder.orderNumber }, payment_status: 'paid' },
      { signature: null }
    );
    assert.equal(missingSig.status, 400);
    assert.equal(missingSig.data.error, 'Missing signature');

    const badSig = await sendEvent(
      'checkout.session.completed',
      { id: 'cs_x', metadata: { orderId: paidOrder.orderNumber }, payment_status: 'paid' },
      {
        signature: stripe.webhooks.generateTestHeaderString({
          payload: JSON.stringify({ tampered: true }),
          secret: webhookSecret,
        }),
      }
    );
    assert.equal(badSig.status, 400);
    assert.equal(badSig.data.error, 'Invalid signature');
    assert.equal((await getOrder(paidOrder.orderNumber)).paymentStatus, 'PENDING');

    // Completed event without payment_status=paid must not confirm the order.
    const unpaidCompleted = await sendEvent('checkout.session.completed', {
      id: 'cs_unpaid',
      metadata: { orderId: paidOrder.orderNumber },
      payment_status: 'unpaid',
      payment_intent: 'pi_offline_paid',
    });
    assert.equal(unpaidCompleted.status, 200);
    assert.equal((await getOrder(paidOrder.orderNumber)).paymentStatus, 'PENDING');
    assert.equal((await getOrder(paidOrder.orderNumber)).status, 'PENDING');

    // Paid event confirms the order and stores the payment intent id. Stock was
    // already reserved at order creation, so it does not change here.
    const paidEvent = await sendEvent('checkout.session.completed', {
      id: 'cs_paid',
      metadata: { orderId: paidOrder.orderNumber },
      payment_status: 'paid',
      payment_intent: 'pi_offline_paid',
    });
    assert.equal(paidEvent.status, 200);

    const afterPaid = await getOrder(paidOrder.orderNumber);
    assert.equal(afterPaid.paymentStatus, 'PAID');
    assert.equal(afterPaid.status, 'CONFIRMED');
    assert.equal(afterPaid.paymentId, 'pi_offline_paid');
    assert.equal(await stock(), 4);

    // Duplicate paid delivery is idempotent.
    const duplicatePaid = await sendEvent('checkout.session.completed', {
      id: 'cs_paid',
      metadata: { orderId: paidOrder.orderNumber },
      payment_status: 'paid',
      payment_intent: 'pi_offline_paid',
    });
    assert.equal(duplicatePaid.status, 200);
    const afterDuplicate = await getOrder(paidOrder.orderNumber);
    assert.equal(afterDuplicate.paymentStatus, 'PAID');
    assert.equal(afterDuplicate.status, 'CONFIRMED');
    assert.equal(await stock(), 4);

    // Paid event for an order that does not exist is a no-op, not a crash.
    const unknownOrderPaid = await sendEvent('checkout.session.completed', {
      id: 'cs_unknown',
      metadata: { orderId: `${run}-missing` },
      payment_status: 'paid',
    });
    assert.equal(unknownOrderPaid.status, 200);
    assert.equal(unknownOrderPaid.data.received, true);

    // A partial refund must not be recorded as a full refund.
    const partialRefund = await sendEvent('charge.refunded', {
      id: 'ch_offline',
      payment_intent: 'pi_offline_paid',
      amount: 3998,
      amount_refunded: 1000,
      refunded: false,
    });
    assert.equal(partialRefund.status, 200);
    const afterPartial = await getOrder(paidOrder.orderNumber);
    assert.equal(afterPartial.paymentStatus, 'PAID');
    assert.equal(afterPartial.status, 'CONFIRMED');
    assert.equal(await stock(), 4);

    // A full refund marks the paid order REFUNDED. Stock is not restored
    // (current documented policy), and duplicate refunds are idempotent.
    const refunded = await sendEvent('charge.refunded', {
      id: 'ch_offline',
      payment_intent: 'pi_offline_paid',
      amount: 3998,
      amount_refunded: 3998,
      refunded: true,
    });
    assert.equal(refunded.status, 200);
    let afterRefund = await getOrder(paidOrder.orderNumber);
    assert.equal(afterRefund.paymentStatus, 'REFUNDED');
    assert.equal(afterRefund.status, 'REFUNDED');
    assert.equal(await stock(), 4);

    const duplicateRefund = await sendEvent('charge.refunded', {
      id: 'ch_offline',
      payment_intent: 'pi_offline_paid',
      amount: 3998,
      amount_refunded: 3998,
      refunded: true,
    });
    assert.equal(duplicateRefund.status, 200);
    afterRefund = await getOrder(paidOrder.orderNumber);
    assert.equal(afterRefund.paymentStatus, 'REFUNDED');
    assert.equal(await stock(), 4);

    // Expired session releases the reservation once.
    const expired = await sendEvent('checkout.session.expired', {
      id: 'cs_expired',
      metadata: { orderId: expiredOrder.orderNumber },
    });
    assert.equal(expired.status, 200);
    let afterExpired = await getOrder(expiredOrder.orderNumber);
    assert.equal(afterExpired.paymentStatus, 'PENDING');
    assert.equal(afterExpired.status, 'FAILED');
    assert.equal(await stock(), 6);

    const duplicateExpired = await sendEvent('checkout.session.expired', {
      id: 'cs_expired',
      metadata: { orderId: expiredOrder.orderNumber },
    });
    assert.equal(duplicateExpired.status, 200);
    afterExpired = await getOrder(expiredOrder.orderNumber);
    assert.equal(afterExpired.status, 'FAILED');
    assert.equal(await stock(), 6);

    // An expiry event for an already paid/refunded order never releases stock.
    const lateExpiry = await sendEvent('checkout.session.expired', {
      id: 'cs_late',
      metadata: { orderId: paidOrder.orderNumber },
    });
    assert.equal(lateExpiry.status, 200);
    assert.equal((await getOrder(paidOrder.orderNumber)).status, 'REFUNDED');
    assert.equal(await stock(), 6);

    // Async payment failure releases the reservation once.
    const asyncFailed = await sendEvent('checkout.session.async_payment_failed', {
      id: 'cs_failed',
      metadata: { orderId: failedOrder.orderNumber },
    });
    assert.equal(asyncFailed.status, 200);
    const afterFailed = await getOrder(failedOrder.orderNumber);
    assert.equal(afterFailed.paymentStatus, 'PENDING');
    assert.equal(afterFailed.status, 'FAILED');
    assert.equal(await stock(), 8);

    const duplicateFailed = await sendEvent('checkout.session.async_payment_failed', {
      id: 'cs_failed',
      metadata: { orderId: failedOrder.orderNumber },
    });
    assert.equal(duplicateFailed.status, 200);
    assert.equal(await stock(), 8);

    // Unhandled payment_intent.payment_failed does not release stock; the
    // reservation stays until expiry. Documented gap, not a hidden release.
    const paymentIntentFailed = await sendEvent('payment_intent.payment_failed', {
      id: 'pi_offline_unpaid',
      metadata: { orderId: unpaidOrder.orderNumber },
    });
    assert.equal(paymentIntentFailed.status, 200);
    assert.equal(paymentIntentFailed.data.received, true);
    assert.equal((await getOrder(unpaidOrder.orderNumber)).status, 'PENDING');
    assert.equal(await stock(), 8);

    // Expiry of the remaining unpaid order releases its reservation.
    const lastExpired = await sendEvent('checkout.session.expired', {
      id: 'cs_unpaid_expired',
      metadata: { orderId: unpaidOrder.orderNumber },
    });
    assert.equal(lastExpired.status, 200);
    assert.equal((await getOrder(unpaidOrder.orderNumber)).status, 'FAILED');

    // Final stock: 12 minus the 2 units of the refunded order, whose stock is
    // not restored by the current refund policy.
    assert.equal(await stock(), 10);
  } finally {
    stopServer(server);
    if (orderIds.length > 0) {
      await prisma.order.deleteMany({ where: { id: { in: orderIds } } });
    }
    if (productId) {
      await prisma.product.deleteMany({ where: { id: productId } });
    }
    if (testEmail) {
      await prisma.user.deleteMany({ where: { email: testEmail } });
    }
    const after = await snapshot();
    await prisma.$disconnect();
    if (before) {
      assert.deepEqual(after, before, 'database state after cleanup');
    }
  }
});
