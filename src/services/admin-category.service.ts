'use server';

import { revalidatePath } from 'next/cache';
import prisma from '@/lib/prisma';
import { slugify } from '@/lib/utils';
import { cacheDelPattern } from '@/lib/redis';
import { NotFoundError, AppError } from '@/lib/auth-errors';
import { requirePermission } from '@/lib/authz';
import { categoryAdminSchema, type CategoryAdminInput } from '@/lib/validations';

async function uniqueSlug(base: string, ignoreId?: string) {
  const root = slugify(base) || 'category';
  let slug = root;
  let suffix = 1;

  while (true) {
    const existing = await prisma.category.findUnique({ where: { slug } });
    if (!existing || existing.id === ignoreId) return slug;
    suffix += 1;
    slug = `${root}-${suffix}`;
  }
}

async function clearCategoryCaches() {
  revalidatePath('/admin/categories');
  revalidatePath('/admin/products');
  revalidatePath('/categories');
  revalidatePath('/products');
  revalidatePath('/');
  await cacheDelPattern('categories:');
}

export async function adminListCategories() {
  await requirePermission('catalog:read');

  return prisma.category.findMany({
    orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    include: {
      _count: { select: { products: true } },
    },
  });
}

export async function adminGetCategory(id: string) {
  await requirePermission('catalog:read');

  const category = await prisma.category.findUnique({ where: { id } });
  if (!category) throw new NotFoundError('Category not found');
  return category;
}

export async function createCategory(rawData: CategoryAdminInput) {
  await requirePermission('catalog:write');

  const data = categoryAdminSchema.parse(rawData);
  const slug = await uniqueSlug(data.name);

  const category = await prisma.category.create({
    data: {
      name: data.name,
      slug,
      description: data.description || null,
      sortOrder: data.sortOrder,
      isActive: data.isActive,
    },
  });

  await clearCategoryCaches();
  return category;
}

export async function updateCategory(id: string, rawData: CategoryAdminInput) {
  await requirePermission('catalog:write');

  const data = categoryAdminSchema.parse(rawData);
  const existing = await prisma.category.findUnique({ where: { id } });
  if (!existing) throw new NotFoundError('Category not found');

  const slug = await uniqueSlug(data.name, id);

  const category = await prisma.category.update({
    where: { id },
    data: {
      name: data.name,
      slug,
      description: data.description || null,
      sortOrder: data.sortOrder,
      isActive: data.isActive,
    },
  });

  await clearCategoryCaches();
  return category;
}

export async function deleteCategory(id: string) {
  await requirePermission('catalog:write');

  const existing = await prisma.category.findUnique({
    where: { id },
    include: { _count: { select: { products: true } } },
  });
  if (!existing) throw new NotFoundError('Category not found');

  if (existing._count.products > 0) {
    throw new AppError(
      'This category still has products. Move them to another category before deleting it.'
    );
  }

  await prisma.category.delete({ where: { id } });
  await clearCategoryCaches();
  return { success: true };
}
