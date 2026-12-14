'use server';

import { revalidatePath } from 'next/cache';
import prisma from '@/lib/prisma';
import { NotFoundError, AppError } from '@/lib/auth-errors';
import { requirePermission } from '@/lib/authz';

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
 * Every admin order action re-checks the current database role itself —
 * mirrors the same defense-in-depth pattern used in admin-product.service.ts,
 * since these are server actions that could in principle be invoked
 * directly and shouldn't rely on the page-level guard alone.
 */

export async function adminListOrders(params: {
  search?: string;
  status?: string;
  page?: number;
} = {}) {
  await requirePermission('orders:read');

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
  await requirePermission('orders:read');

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
  await requirePermission('orders:write');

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
