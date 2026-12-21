'use server';

import { revalidatePath } from 'next/cache';
import { headers } from 'next/headers';
import prisma from '@/lib/prisma';
import { UnauthorizedError, AppError } from '@/lib/auth-errors';
import { getAuthenticatedUser } from '@/lib/authz';
import { cancelUnpaidOrderForUser } from '@/lib/order-recovery';
import { checkSharedRateLimit, AUTH_RATE_LIMITS } from '@/lib/auth-rate-limit';
import { getClientIp } from '@/lib/request-ip';

// Order creation now lives only in the idempotent M2 checkout service
// (src/lib/checkout-service.ts). No exported action may create an order
// without a persisted PaymentAttempt.

export async function getOrders(page = 1, limit = 10) {
  const user = await getAuthenticatedUser();
  if (!user) throw new UnauthorizedError();

  const [orders, total] = await Promise.all([
    prisma.order.findMany({
      where: { userId: user.id },
      orderBy: { createdAt: 'desc' },
      skip: (page - 1) * limit,
      take: limit,
      include: {
        items: { take: 3 },
        _count: { select: { items: true } },
      },
    }),
    prisma.order.count({ where: { userId: user.id } }),
  ]);

  return {
    orders,
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
    },
  };
}

/**
 * Public order lookup for the /track-order page — no login required.
 * Authorization is done by matching the provided email against the order's
 * own account email instead of a session, so a guest can check status
 * without signing in, but can't look up someone else's order by guessing
 * an order number alone. Expected failures are returned as values because
 * production server actions mask thrown error messages.
 */
export async function trackOrderPublic(orderNumber: string, email: string) {
  try {
    const ip = getClientIp(
      headers() as unknown as Record<string, string | string[] | undefined>
    );
    const limit = await checkSharedRateLimit(
      `track:ip:${ip}`,
      AUTH_RATE_LIMITS.trackIp
    );
    if (!limit.success) {
      return {
        ok: false as const,
        error: 'Too many tracking requests. Please try again later.',
      };
    }

    if (!orderNumber.trim() || !email.trim()) {
      return {
        ok: false as const,
        error: 'Enter your order number and email.',
      };
    }

    const order = await prisma.order.findUnique({
      where: { orderNumber },
      select: {
        orderNumber: true,
        status: true,
        paymentStatus: true,
        trackingNumber: true,
        createdAt: true,
        total: true,
        user: { select: { email: true } },
        items: {
          select: { id: true, name: true, quantity: true, total: true },
        },
      },
    });

    if (!order || order.user.email.toLowerCase() !== email.trim().toLowerCase()) {
      return {
        ok: false as const,
        error: 'No matching order found for that order number and email.',
      };
    }

    // Return only public order fields as plain values so the client never
    // receives internal fields (user id, cost, internal ids) or Decimal objects.
    return {
      ok: true as const,
      order: {
        orderNumber: order.orderNumber,
        status: order.status as string,
        paymentStatus: order.paymentStatus as string,
        trackingNumber: order.trackingNumber,
        createdAt: order.createdAt,
        total: Number(order.total),
        items: order.items.map((item) => ({
          id: item.id,
          name: item.name,
          quantity: item.quantity,
          total: Number(item.total),
        })),
      },
    };
  } catch (error) {
    console.error(
      'Track order error:',
      error instanceof Error ? error.name : 'UnknownError'
    );
    return {
      ok: false as const,
      error: 'Could not look up this order right now. Please try again.',
    };
  }
}

export async function getOrder(orderNumber: string) {
  const user = await getAuthenticatedUser();
  if (!user) throw new UnauthorizedError();

  const order = await prisma.order.findUnique({
    where: { orderNumber },
    include: {
      items: {
        include: { product: { include: { images: { take: 1 } } } },
      },
      invoices: true,
      refunds: {
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          amountMinor: true,
          currency: true,
          status: true,
          createdAt: true,
          refundedAt: true,
        },
      },
    },
  });

  if (!order || order.userId !== user.id) {
    throw new AppError('Order not found', 404);
  }

  return order;
}

export async function cancelOrder(orderNumber: string) {
  const user = await getAuthenticatedUser();
  if (!user) throw new UnauthorizedError();

  // Cancellation only applies to an unpaid, pending order owned by the
  // caller. Paid orders need a verified refund; stock is restored exactly
  // once for product and variant lines.
  const result = await cancelUnpaidOrderForUser(orderNumber, user.id);

  if (result === 'not_found') {
    throw new AppError('Order not found', 404);
  }

  if (result === 'paid') {
    throw new AppError(
      'Paid orders cannot be cancelled here. Contact support for a refund.'
    );
  }

  if (result === 'not_cancellable') {
    throw new AppError('Order cannot be cancelled');
  }

  revalidatePath('/account/orders');
  revalidatePath(`/account/orders/${orderNumber}`);
  return { success: true };
}

// Stripe Checkout Session creation now lives in the idempotent M2 checkout
// service (src/lib/checkout-service.ts). No path may create a Stripe Session
// without a persisted PaymentAttempt.
