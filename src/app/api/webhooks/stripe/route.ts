import { headers } from 'next/headers';
import { NextResponse } from 'next/server';
import prisma from '@/lib/prisma';
import { constructWebhookEvent } from '@/lib/stripe';
import { sendOrderConfirmationEmail } from '@/lib/email';
import {
  canReleaseOrderStock,
  checkoutOrderId,
  isPaidCheckoutSession,
} from '@/lib/order-policy';

/**
 * Stripe webhook.
 *
 * Rules:
 * - The signature is always verified before any database write.
 * - An order becomes PAID only when Stripe reports payment_status = "paid".
 * - Every transition is guarded by the current order state, so a duplicated
 *   or out-of-order event cannot pay twice or restore stock twice.
 * - An unpaid order that expires releases its reserved stock.
 */

async function markOrderPaid(orderNumber: string, paymentIntentId?: string | null) {
  const updated = await prisma.order.updateMany({
    where: {
      orderNumber,
      paymentStatus: 'PENDING',
      status: { notIn: ['CANCELLED', 'REFUNDED', 'FAILED'] },
    },
    data: {
      paymentStatus: 'PAID',
      status: 'CONFIRMED',
      ...(paymentIntentId ? { paymentId: paymentIntentId } : {}),
    },
  });

  // Already paid or closed — nothing more to do. This makes retries safe.
  if (updated.count === 0) return;

  const order = await prisma.order.findUnique({
    where: { orderNumber },
    include: { user: { select: { email: true } } },
  });

  if (order?.user?.email) {
    // Email failures must not fail the webhook and trigger a Stripe retry.
    await sendOrderConfirmationEmail(
      order.user.email,
      order.orderNumber,
      Number(order.total)
    ).catch(() => {});
  }
}

async function releaseUnpaidOrder(orderNumber: string) {
  await prisma.$transaction(async (tx: any) => {
    const order = await tx.order.findUnique({
      where: { orderNumber },
      include: { items: true },
    });

    if (!order || !canReleaseOrderStock(order)) return;

    // Guard the transition: only one event can move this order to FAILED and
    // therefore only one event restores its stock.
    const released = await tx.order.updateMany({
      where: {
        id: order.id,
        paymentStatus: 'PENDING',
        status: { notIn: ['CANCELLED', 'FAILED'] },
      },
      data: { status: 'FAILED' },
    });

    if (released.count === 0) return;

    for (const item of order.items) {
      if (item.variantId) {
        await tx.productVariant.updateMany({
          where: { id: item.variantId },
          data: { stock: { increment: item.quantity } },
        });
      } else {
        await tx.product.updateMany({
          where: { id: item.productId },
          data: { stock: { increment: item.quantity } },
        });
      }
    }
  });
}

export async function POST(req: Request) {
  if (!process.env.STRIPE_WEBHOOK_SECRET) {
    console.error('Stripe webhook received without STRIPE_WEBHOOK_SECRET configured.');
    return NextResponse.json(
      { error: 'Webhook is not configured' },
      { status: 500 }
    );
  }

  const body = await req.text();
  const signature = headers().get('stripe-signature');

  if (!signature) {
    return NextResponse.json(
      { error: 'Missing signature' },
      { status: 400 }
    );
  }

  let event: any;

  try {
    event = await constructWebhookEvent(body, signature);
  } catch (error: any) {
    console.error('Webhook signature error:', error.message);
    return NextResponse.json({ error: 'Invalid signature' }, { status: 400 });
  }

  try {
    switch (event.type) {
      case 'checkout.session.completed':
      case 'checkout.session.async_payment_succeeded': {
        const session = event.data.object;

        // Async payment methods emit "completed" before the money arrives.
        // Only a paid session may confirm an order.
        if (!isPaidCheckoutSession(session)) break;

        const orderNumber = checkoutOrderId(session);

        if (orderNumber) {
          await markOrderPaid(
            orderNumber,
            typeof session.payment_intent === 'string'
              ? session.payment_intent
              : null
          );
        }
        break;
      }

      case 'checkout.session.expired':
      case 'checkout.session.async_payment_failed': {
        const orderNumber = checkoutOrderId(event.data.object);

        if (orderNumber) await releaseUnpaidOrder(orderNumber);
        break;
      }

      case 'charge.refunded': {
        const paymentIntentId = event.data.object.payment_intent;

        if (typeof paymentIntentId === 'string') {
          await prisma.order.updateMany({
            where: { paymentId: paymentIntentId, paymentStatus: 'PAID' },
            data: { paymentStatus: 'REFUNDED', status: 'REFUNDED' },
          });
        }
        break;
      }
    }

    return NextResponse.json({ received: true });
  } catch (error: any) {
    console.error('Webhook handling error:', error.message);

    // A 500 makes Stripe retry. The state guards keep retries idempotent.
    return NextResponse.json({ error: 'Webhook handling failed' }, { status: 500 });
  }
}
