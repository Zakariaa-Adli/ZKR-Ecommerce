import { NextRequest, NextResponse } from 'next/server';
import prisma from '@/lib/prisma';
import { rateLimit } from '@/lib/redis';

export async function GET(req: NextRequest) {
  const ip =
    req.headers.get('x-forwarded-for')?.split(',')[0] || 'unknown';

  const { success } = await rateLimit(`search:${ip}`, 30, 60);

  if (!success) {
    return NextResponse.json(
      { error: 'Too many requests' },
      { status: 429 }
    );
  }

  const { searchParams } = new URL(req.url);
  const query = searchParams.get('q');

  if (!query || query.length < 2) {
    return NextResponse.json({ products: [] });
  }

  const products = await prisma.product.findMany({
    where: {
      isActive: true,
      OR: [
        { name: { contains: query, mode: 'insensitive' } },
        { description: { contains: query, mode: 'insensitive' } },
        { sku: { contains: query, mode: 'insensitive' } },
      ],
    },
    take: 8,
    select: {
      id: true,
      name: true,
      slug: true,
      price: true,
      compareAtPrice: true,
      stock: true,
      images: {
        orderBy: { position: 'asc' },
        take: 1,
        select: { url: true },
      },
      category: { select: { name: true, slug: true } },
    },
  });

  // Public search results only: no cost or internal fields, plain numbers.
  return NextResponse.json({
    products: products.map((product) => ({
      id: product.id,
      name: product.name,
      slug: product.slug,
      price: Number(product.price),
      compareAtPrice:
        product.compareAtPrice != null ? Number(product.compareAtPrice) : null,
      stock: product.stock,
      images: product.images,
      category: product.category,
    })),
  });
}