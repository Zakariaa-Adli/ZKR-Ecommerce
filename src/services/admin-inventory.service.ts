'use server';

import { revalidatePath } from 'next/cache';
import prisma from '@/lib/prisma';
import { cacheDelPattern } from '@/lib/redis';
import { NotFoundError, AppError } from '@/lib/auth-errors';
import { requirePermission } from '@/lib/authz';

async function clearInventoryCaches() {
  revalidatePath('/admin/inventory');
  revalidatePath('/admin/products');
  revalidatePath('/products');
  revalidatePath('/');
  await cacheDelPattern('products:');
  await cacheDelPattern('product:slug:');
}

export async function adminListInventory(params: { search?: string } = {}) {
  await requirePermission('catalog:read');

  const search = params.search?.trim();
  const where: any = { deletedAt: null };
  if (search) {
    where.OR = [
      { name: { contains: search, mode: 'insensitive' } },
      { sku: { contains: search, mode: 'insensitive' } },
    ];
  }

  return prisma.product.findMany({
    where,
    orderBy: [{ stock: 'asc' }, { name: 'asc' }],
    select: {
      id: true,
      name: true,
      sku: true,
      stock: true,
      price: true,
      isActive: true,
      updatedAt: true,
      category: { select: { id: true, name: true } },
    },
  });
}

export async function adminUpdateProductStock(productId: string, stock: number) {
  await requirePermission('catalog:write');

  if (typeof stock !== 'number' || !Number.isInteger(stock)) {
    throw new AppError('Stock must be a whole number.');
  }
  if (stock < 0 || stock > 1_000_000) {
    throw new AppError('Stock must be between 0 and 1,000,000.');
  }

  const existing = await prisma.product.findFirst({
    where: { id: productId, deletedAt: null },
    select: { id: true },
  });
  if (!existing) throw new NotFoundError('Product not found');

  const updated = await prisma.product.update({
    where: { id: productId },
    data: { stock },
    select: { id: true, stock: true },
  });

  await clearInventoryCaches();
  return { success: true, stock: updated.stock };
}
