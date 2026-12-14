'use server';

import prisma from '@/lib/prisma';
import { NotFoundError } from '@/lib/auth-errors';
import { requirePermission } from '@/lib/authz';

export async function adminListCustomers(params: { search?: string; page?: number } = {}) {
  await requirePermission('customers:read');

  const { search, page = 1 } = params;
  const limit = 20;

  const where: any = { role: 'CUSTOMER', deletedAt: null };
  if (search) {
    where.OR = [
      { name: { contains: search, mode: 'insensitive' } },
      { email: { contains: search, mode: 'insensitive' } },
    ];
  }

  const [users, total] = await Promise.all([
    prisma.user.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip: (page - 1) * limit,
      take: limit,
      select: {
        id: true,
        name: true,
        email: true,
        status: true,
        createdAt: true,
        lastLoginAt: true,
        _count: { select: { orders: true } },
      },
    }),
    prisma.user.count({ where }),
  ]);

  // Real lifetime spend per customer, from paid orders only.
  const userIds = users.map((u: any) => u.id);
  const spendByUser = userIds.length
    ? await prisma.order.groupBy({
        by: ['userId'],
        where: { userId: { in: userIds }, paymentStatus: 'PAID' },
        _sum: { total: true },
      })
    : [];
  const spendMap = new Map(spendByUser.map((s: any) => [s.userId, Number(s._sum.total || 0)]));

  const customers = users.map((u: any) => ({
    ...u,
    totalSpent: spendMap.get(u.id) || 0,
  }));

  return { customers, total, pages: Math.ceil(total / limit) };
}

export async function adminGetCustomer(id: string) {
  await requirePermission('customers:read');

  const user = await prisma.user.findFirst({
    where: { id, role: 'CUSTOMER', deletedAt: null },
    include: {
      orders: {
        orderBy: { createdAt: 'desc' },
        take: 10,
        select: { id: true, orderNumber: true, status: true, total: true, createdAt: true },
      },
      _count: { select: { orders: true, reviews: true } },
    },
  });

  if (!user) throw new NotFoundError('Customer not found');
  return user;
}
