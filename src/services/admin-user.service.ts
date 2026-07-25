'use server';

import { auth } from '@/lib/auth';
import prisma from '@/lib/prisma';
import { ForbiddenError, UnauthorizedError, NotFoundError } from '@/lib/auth-errors';

const ADMIN_ROLES = ['ADMIN', 'SUPER_ADMIN', 'MANAGER'];

async function requireAdmin() {
  const session = await auth();
  if (!session?.user) throw new UnauthorizedError();
  if (!ADMIN_ROLES.includes((session.user as any).role)) {
    throw new ForbiddenError('You do not have permission to view customers.');
  }
  return session.user;
}

export async function adminListCustomers(params: { search?: string; page?: number } = {}) {
  await requireAdmin();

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
  await requireAdmin();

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
