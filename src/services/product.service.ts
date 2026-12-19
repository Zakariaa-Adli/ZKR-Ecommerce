'use server';

import { revalidatePath } from 'next/cache';
import prisma from '@/lib/prisma';
import { cacheGet, cacheSet, cacheDel } from '@/lib/redis';
import { productSchema, ProductInput } from '@/lib/validations';
import { slugify } from '@/lib/utils';

type ProductFilters = {
  search?: string;
  category?: string; // category slug, e.g. 'electronics'
  brand?: string; // brand slug
  onSale?: boolean;
  minPrice?: number;
  maxPrice?: number;
  isFeatured?: boolean;
  isNew?: boolean;
  isBestSeller?: boolean;
  sortBy?: 'newest' | 'price_asc' | 'price_desc' | 'popular' | 'rating';
  page?: number;
  limit?: number;
};

type ProductResult = {
  products: any[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
};

/**
 * Explicit public product fields. Internal values such as cost and weight must
 * never be sent to client components or client-callable server actions, and
 * Decimal values are converted to plain numbers before they cross that
 * boundary.
 */
const publicProductSelect = {
  id: true,
  name: true,
  slug: true,
  sku: true,
  description: true,
  shortDescription: true,
  price: true,
  compareAtPrice: true,
  stock: true,
  isActive: true,
  isFeatured: true,
  isBestSeller: true,
  isNew: true,
  createdAt: true,
  categoryId: true,
  images: {
    orderBy: { position: 'asc' as const },
    take: 1,
    select: { id: true, url: true, alt: true },
  },
  category: { select: { id: true, name: true, slug: true } },
  brand: { select: { id: true, name: true, slug: true } },
  variants: {
    select: { id: true, name: true, price: true, stock: true, sku: true },
  },
  _count: { select: { reviews: true, ratings: true } },
} as const;

const productCardSelect = {
  ...publicProductSelect,
  ratings: { select: { value: true } },
} as const;

function toPlainProduct(product: any) {
  const ratings: Array<{ value: number }> = product.ratings ?? [];
  const { ratings: _ratings, ...rest } = product;

  return {
    ...rest,
    price: Number(product.price),
    compareAtPrice:
      product.compareAtPrice == null ? null : Number(product.compareAtPrice),
    variants: (product.variants ?? []).map((variant: any) => ({
      ...variant,
      price: Number(variant.price),
    })),
    averageRating:
      ratings.length > 0
        ? ratings.reduce((sum, rating) => sum + rating.value, 0) /
          ratings.length
        : 0,
  };
}

export async function getProducts(filters: ProductFilters = {}): Promise<ProductResult> {
  try {
    const cacheKey = `products:${JSON.stringify(filters)}`;
    const cached = await cacheGet<ProductResult>(cacheKey);
    if (cached) return cached;

    const {
      search,
      category,
      brand,
      onSale,
      minPrice,
      maxPrice,
      isFeatured,
      isNew,
      isBestSeller,
      sortBy = 'newest',
      page = 1,
      limit = 12,
    } = filters;

    const where: any = {
      isActive: true,
      deletedAt: null,
    };

    if (search) {
      where.OR = [
        { name: { contains: search, mode: 'insensitive' } },
        { description: { contains: search, mode: 'insensitive' } },
        { sku: { contains: search, mode: 'insensitive' } },
      ];
    }

    // Category/brand links throughout the app use slugs (e.g. ?category=electronics),
    // so filter via the relation rather than matching a raw categoryId/brandId.
    if (category) where.category = { slug: category };
    if (brand) where.brand = { slug: brand };
    if (isFeatured !== undefined) where.isFeatured = isFeatured;
    if (isNew !== undefined) where.isNew = isNew;
    if (isBestSeller !== undefined) where.isBestSeller = isBestSeller;

    if (onSale) {
      // compareAtPrice is only ever set when there's a genuine discount
      // (see FlashDeals/homepage, which use the same convention).
      where.compareAtPrice = { not: null };
    }

    if (minPrice !== undefined || maxPrice !== undefined) {
      where.price = {};
      if (minPrice !== undefined) where.price.gte = minPrice;
      if (maxPrice !== undefined) where.price.lte = maxPrice;
    }

    const orderBy: any = {
      newest: { createdAt: 'desc' },
      price_asc: { price: 'asc' },
      price_desc: { price: 'desc' },
      popular: [{ isBestSeller: 'desc' }, { createdAt: 'desc' }],
      rating: [{ ratings: { _count: 'desc' } }, { createdAt: 'desc' }],
    }[sortBy];

    const [products, total] = await Promise.all([
      prisma.product.findMany({
        where,
        orderBy,
        skip: (page - 1) * limit,
        take: limit,
        select: productCardSelect,
      }),
      prisma.product.count({ where }),
    ]);

    const result: ProductResult = {
      products: products.map(toPlainProduct),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };

    await cacheSet(cacheKey, result, 300);
    return result;
  } catch (error) {
    console.error('getProducts error:', error);
    return {
      products: [],
      pagination: {
        page: filters.page || 1,
        limit: filters.limit || 12,
        total: 0,
        totalPages: 0,
      },
    };
  }
}

export async function getProductBySlug(slug: string) {
  try {
    const cacheKey = `product:slug:${slug}`;
    const cached = await cacheGet<any>(cacheKey);
    if (cached) return cached;

    const product = await prisma.product.findFirst({
      where: { slug, isActive: true, deletedAt: null },
      select: {
        ...publicProductSelect,
        images: {
          orderBy: { position: 'asc' },
          select: { id: true, url: true, alt: true },
        },
        variants: {
          orderBy: { name: 'asc' },
          select: { id: true, name: true, price: true, stock: true, sku: true },
        },
        ratings: {
          orderBy: { createdAt: 'desc' },
          select: { id: true, value: true },
        },
        reviews: {
          where: { isApproved: true },
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            content: true,
            rating: true,
            isVerified: true,
            createdAt: true,
            user: { select: { name: true } },
          },
        },
      },
    });

    if (!product) return null;

    const related = await prisma.product.findMany({
      where: {
        categoryId: product.categoryId,
        id: { not: product.id },
        isActive: true,
        deletedAt: null,
      },
      take: 4,
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        name: true,
        slug: true,
        price: true,
        compareAtPrice: true,
        stock: true,
        isNew: true,
        isFeatured: true,
        images: {
          orderBy: { position: 'asc' },
          take: 1,
          select: { url: true },
        },
        variants: { select: { id: true, name: true, price: true, stock: true } },
        ratings: { select: { value: true } },
        _count: { select: { reviews: true, ratings: true } },
      },
    });

    const ratings = product.ratings || [];
    const avgRating =
      ratings.length > 0
        ? ratings.reduce((sum: number, r: any) => sum + Number(r.value ?? 0), 0) /
          ratings.length
        : 0;

    const result = {
      ...product,
      price: Number(product.price),
      compareAtPrice:
        product.compareAtPrice == null ? null : Number(product.compareAtPrice),
      variants: product.variants.map((variant) => ({
        ...variant,
        price: Number(variant.price),
      })),
      ratings: ratings.map((rating) => ({
        id: rating.id,
        value: rating.value,
      })),
      avgRating,
      related: related.map((item) => ({
        ...item,
        price: Number(item.price),
        compareAtPrice:
          item.compareAtPrice == null ? null : Number(item.compareAtPrice),
        variants: item.variants.map((variant) => ({
          ...variant,
          price: Number(variant.price),
        })),
        averageRating:
          item.ratings.length > 0
            ? item.ratings.reduce((sum, rating) => sum + rating.value, 0) /
              item.ratings.length
            : 0,
      })),
    };

    await cacheSet(cacheKey, result, 300);
    return result;
  } catch (error) {
    console.error('getProductBySlug error:', error);
    return null;
  }
}

/**
 * Real product recommendations for the cart and checkout pages (both
 * client components, so this is called directly as a server action
 * rather than awaited during a server render).
 */
export async function getRecommendedProducts(excludeIds: string[] = [], limit = 4) {
  try {
    const products = await prisma.product.findMany({
      where: {
        isActive: true,
        deletedAt: null,
        ...(excludeIds.length > 0 ? { id: { notIn: excludeIds } } : {}),
      },
      take: limit,
      orderBy: [{ isBestSeller: 'desc' }, { isFeatured: 'desc' }, { createdAt: 'desc' }],
      select: productCardSelect,
    });

    return products.map(toPlainProduct);
  } catch (error) {
    console.error('getRecommendedProducts error:', error);
    return [];
  }
}

export async function getFeaturedProducts() {
  try {
    const cacheKey = 'products:featured';
    const cached = await cacheGet<any[]>(cacheKey);
    if (cached) return cached;

    const products = await prisma.product.findMany({
      where: { isFeatured: true, isActive: true, deletedAt: null },
      take: 8,
      select: productCardSelect,
      orderBy: { createdAt: 'desc' },
    });

    const plain = products.map(toPlainProduct);
    await cacheSet(cacheKey, plain, 300);
    return plain;
  } catch (error) {
    console.error('getFeaturedProducts error:', error);
    return [];
  }
}

export async function getNewArrivals() {
  try {
    const cacheKey = 'products:new';
    const cached = await cacheGet<any[]>(cacheKey);
    if (cached) return cached;

    const products = await prisma.product.findMany({
      where: { isNew: true, isActive: true, deletedAt: null },
      take: 8,
      select: productCardSelect,
      orderBy: { createdAt: 'desc' },
    });

    const plain = products.map(toPlainProduct);
    await cacheSet(cacheKey, plain, 300);
    return plain;
  } catch (error) {
    console.error('getNewArrivals error:', error);
    return [];
  }
}

export async function getBestSellers() {
  try {
    const cacheKey = 'products:bestsellers';
    const cached = await cacheGet<any[]>(cacheKey);
    if (cached) return cached;

    const products = await prisma.product.findMany({
      where: { isBestSeller: true, isActive: true, deletedAt: null },
      take: 8,
      select: productCardSelect,
      orderBy: { createdAt: 'desc' },
    });

    const plain = products.map(toPlainProduct);
    await cacheSet(cacheKey, plain, 300);
    return plain;
  } catch (error) {
    console.error('getBestSellers error:', error);
    return [];
  }
}

/**
 * Real, homepage-facing store stats — replaces any hardcoded/fabricated
 * numbers like "50K+ Happy Customers" or "4.9★ Average Rating".
 */
export async function getHomeStats() {
  try {
    const cacheKey = 'stats:home';
    const cached = await cacheGet<{ customerCount: number; averageRating: number; ratingCount: number }>(cacheKey);
    if (cached) return cached;

    const [customerCount, ratingAgg] = await Promise.all([
      prisma.user.count({ where: { role: 'CUSTOMER', deletedAt: null } }),
      prisma.rating.aggregate({ _avg: { value: true }, _count: { value: true } }),
    ]);

    const stats = {
      customerCount,
      averageRating: ratingAgg._avg.value || 0,
      ratingCount: ratingAgg._count.value,
    };

    await cacheSet(cacheKey, stats, 300);
    return stats;
  } catch (error) {
    console.error('getHomeStats error:', error);
    return { customerCount: 0, averageRating: 0, ratingCount: 0 };
  }
}

/**
 * Real, approved customer reviews for the homepage "testimonials" section —
 * never fabricated names/quotes. Returns an empty array if no reviews have
 * been approved yet, so the section can honestly hide itself rather than
 * show placeholder content.
 */
export async function getFeaturedTestimonials(limit = 3) {
  try {
    const reviews = await prisma.review.findMany({
      where: { isApproved: true, rating: { gte: 4 } },
      orderBy: [{ rating: 'desc' }, { createdAt: 'desc' }],
      take: limit,
      include: {
        user: { select: { name: true } },
        product: { select: { name: true, slug: true } },
      },
    });
    return reviews;
  } catch (error) {
    console.error('getFeaturedTestimonials error:', error);
    return [];
  }
}