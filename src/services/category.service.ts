'use server';

import prisma from '@/lib/prisma';
import { cacheGet, cacheSet } from '@/lib/redis';

/**
 * Real, active categories with real product counts — replaces any
 * hardcoded category list. Used by the /categories page and the product
 * filters sidebar.
 */
export async function getCategories() {
  try {
    const cacheKey = 'categories:all';
    const cached = await cacheGet<any[]>(cacheKey);
    if (cached) return cached;

    const categories = await prisma.category.findMany({
      where: { isActive: true },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      include: {
        _count: {
          select: {
            products: { where: { isActive: true, deletedAt: null } },
          },
        },
      },
    });

    await cacheSet(cacheKey, categories, 300);
    return categories;
  } catch (error) {
    console.error('getCategories error:', error);
    return [];
  }
}

/**
 * Real, active brands — used by the product filters sidebar.
 */
export async function getBrands() {
  try {
    const cacheKey = 'brands:all';
    const cached = await cacheGet<any[]>(cacheKey);
    if (cached) return cached;

    const brands = await prisma.brand.findMany({
      where: { isActive: true },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      include: {
        _count: {
          select: {
            products: { where: { isActive: true, deletedAt: null } },
          },
        },
      },
    });

    await cacheSet(cacheKey, brands, 300);
    return brands;
  } catch (error) {
    console.error('getBrands error:', error);
    return [];
  }
}
