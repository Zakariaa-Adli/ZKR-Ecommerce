'use server';

import { revalidatePath } from 'next/cache';
import { auth } from '@/lib/auth';
import prisma from '@/lib/prisma';
import { ForbiddenError, UnauthorizedError, NotFoundError, AppError } from '@/lib/auth-errors';

const ADMIN_ROLES = ['ADMIN', 'SUPER_ADMIN', 'MANAGER'];

const VALID_STATUSES = [
  'PENDING',
  'CONFIRMED',
  'PROCESSING',
  'SHIPPED',
  'DELIVERED',
  'CANCELLED',
  'REFUNDED',
  'FAILED',
];

/**
 * Every admin order mutation re-checks the session and role itself —
 * mirrors the same defense-in-depth pattern used in admin-product.service.ts,
 * since these are server actions that could in principle be invoked
 * directly and shouldn't rely on the page-level guard alone.
 */
async function requireAdmin() {
  const session = await auth();
  if (!session?.user) throw new UnauthorizedError();
  if (!ADMIN_ROLES.includes((session.user as any).role)) {
    throw new ForbiddenError('You do not have permission to manage orders.');
  }
  return session.user;
}

export async function adminListOrders(params: {
  search?: string;
  status?: string;
  page?: number;
} = {}) {
  await requireAdmin();

  const { search, status, page = 1 } = params;
  const limit = 20;

  const where: any = {};

  if (status && VALID_STATUSES.includes(status)) {
    where.status = status;
  }

  if (search) {
    where.OR = [
      { orderNumber: { contains: search, mode: 'insensitive' } },
      { user: { email: { contains: search, mode: 'insensitive' } } },
      { user: { name: { contains: search, mode: 'insensitive' } } },
    ];
  }

  const [orders, total] = await Promise.all([
    prisma.order.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip: (page - 1) * limit,
      take: limit,
      include: {
        user: { select: { name: true, email: true } },
        _count: { select: { items: true } },
      },
    }),
    prisma.order.count({ where }),
  ]);

  return { orders, total, pages: Math.ceil(total / limit) };
}

export async function adminGetOrder(orderNumber: string) {
  await requireAdmin();

  const order = await prisma.order.findUnique({
    where: { orderNumber },
    include: {
      user: { select: { name: true, email: true } },
      items: {
        include: { product: { include: { images: { take: 1 } } } },
      },
    },
  });

  if (!order) throw new NotFoundError('Order not found');
  return order;
}

export async function adminUpdateOrderStatus(orderNumber: string, status: string) {
  await requireAdmin();

  if (!VALID_STATUSES.includes(status)) {
    throw new AppError('Invalid order status');
  }

  const existing = await prisma.order.findUnique({ where: { orderNumber } });
  if (!existing) throw new NotFoundError('Order not found');

  const order = await prisma.order.update({
    where: { orderNumber },
    data: { status: status as any },
  });

  revalidatePath('/admin/orders');
  revalidatePath(`/admin/orders/${orderNumber}`);
  revalidatePath('/account/orders');
  revalidatePath(`/account/orders/${orderNumber}`);

  return { success: true, order };
}
