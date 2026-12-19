import { NextRequest, NextResponse } from 'next/server';
import prisma from '@/lib/prisma';
import { checkSharedRateLimit } from '@/lib/auth-rate-limit';
import { getClientIpFromHeaders } from '@/lib/request-ip';

const SEARCH_RATE_LIMIT = { limit: 30, windowSeconds: 60 };
const MAX_SEARCH_QUERY_LENGTH = 100;

export async function GET(req: NextRequest) {
  const ip = getClientIpFromHeaders(req.headers);
  const limit = await checkSharedRateLimit(`search:ip:${ip}`, SEARCH_RATE_LIMIT);

  if (!limit.success) {
    return NextResponse.json(
      { error: 'Too many requests' },
      {
        status: 429,
        headers: { 'Retry-After': String(Math.max(1, limit.retryAfterSeconds)) },
      }
    );
  }

  const { searchParams } = new URL(req.url);
  const query = searchParams.get('q')?.trim() ?? '';

  if (!query || query.length < 2) {
    return NextResponse.json({ products: [] });
  }

  if (query.length > MAX_SEARCH_QUERY_LENGTH) {
    return NextResponse.json(
      { error: 'Search query is too long' },
      { status: 400 }
    );
  }

  try {
    const products = await prisma.product.findMany({
      where: {
        isActive: true,
        deletedAt: null,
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
  } catch (error) {
    console.error(
      'Product search error:',
      error instanceof Error ? error.name : 'UnknownError'
    );
    return NextResponse.json(
      { error: 'Search is temporarily unavailable.' },
      { status: 503 }
    );
  }
}
