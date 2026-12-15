// src/app/(public)/products/page.tsx

import { Suspense } from 'react';
import Link from 'next/link';
import { SearchX } from 'lucide-react';
import { ProductCard } from '@/components/ecommerce/product-card';
import { ProductFilters } from '@/components/ecommerce/product-filters';
import { ProductGridSkeleton } from '@/components/ecommerce/product-skeleton';
import { getProducts } from '@/services/product.service';
import { getCategories, getBrands } from '@/services/category.service';
import { Pagination } from '@/components/ui/pagination';
import { Button } from '@/components/ui/button';

type Product = {
  id: string;
  name: string;
  slug: string;
  price: number;
  compareAtPrice?: number | null;
  images: any[];
  category?: {
    name: string;
    slug: string;
  } | null;
  brand?: {
    name: string;
    slug: string;
  } | null;
  isFeatured: boolean;
  isNew: boolean;
  stock: number;
};

type Props = {
  searchParams: {
    page?: string;
    search?: string;
    category?: string;
    brand?: string;
    minPrice?: string;
    maxPrice?: string;
    sort?: string;
    featured?: string;
    new?: string;
    sale?: string;
  };
};

export const metadata = {
  title: 'Products — ZKR',
  description: 'Browse our complete collection of premium products.',
};

const SORT_OPTIONS = [
  'newest',
  'price_asc',
  'price_desc',
  'popular',
  'rating',
] as const;

type SortOption = (typeof SORT_OPTIONS)[number];

/** Unknown or missing sort values fall back to newest instead of leaving the
 * query unordered. */
function parseSort(value: string | undefined): SortOption {
  return SORT_OPTIONS.includes(value as SortOption)
    ? (value as SortOption)
    : 'newest';
}

export default async function ProductsPage({ searchParams }: Props) {

  const page = Number(searchParams.page) || 1;

  const [{ products, pagination }, categories, brands] = await Promise.all([
    getProducts({
      search: searchParams.search,

      category: searchParams.category,

      brand: searchParams.brand,

      onSale: searchParams.sale === 'true',

      minPrice: searchParams.minPrice
        ? Number(searchParams.minPrice)
        : undefined,

      maxPrice: searchParams.maxPrice
        ? Number(searchParams.maxPrice)
        : undefined,


      // IMPORTANT FIX
      // only filter when URL contains true
      isFeatured:
        searchParams.featured === 'true'
          ? true
          : undefined,


      isNew:
        searchParams.new === 'true'
          ? true
          : undefined,


      sortBy: parseSort(searchParams.sort),


      page,

      limit: 12,
    }),
    getCategories(),
    getBrands(),
  ]);


  return (
    <div className="container mx-auto px-4 py-10 md:py-12">
      <div className="mb-8 pb-6 border-b border-border flex flex-col sm:flex-row sm:items-end justify-between gap-2">
        <div>
          <h1 className="font-editorial text-4xl md:text-5xl text-foreground">
            Catalog
          </h1>
          <p className="text-sm text-muted-foreground mt-1">
            Browse all available items by category, brand, or price
          </p>
        </div>

        <p className="text-sm text-muted-foreground tabular-price">
          {pagination.total} {pagination.total === 1 ? 'product' : 'products'}
        </p>
      </div>

      <div className="grid lg:grid-cols-[260px_1fr] gap-8">
        <aside className="lg:sticky lg:top-24 lg:self-start">
          <ProductFilters categories={categories} brands={brands} />
        </aside>

        <div>
          <Suspense fallback={<ProductGridSkeleton />}>
            {products.length === 0 ? (
              <div className="text-center py-20 rounded-xl border border-border bg-card">
                <div className="mx-auto w-12 h-12 rounded-lg bg-secondary border border-border flex items-center justify-center mb-4">
                  <SearchX className="w-5 h-5 text-muted-foreground" />
                </div>
                <p className="text-foreground font-medium">No matching products</p>
                <p className="text-muted-foreground text-sm mt-1">
                  Try clearing one or more filters or broadening your search.
                </p>
                <Button variant="outline" className="mt-5" asChild>
                  <Link href="/products">Reset filters</Link>
                </Button>
              </div>
            ) : (
              <>
                <div className="grid grid-cols-2 md:grid-cols-3 gap-4 md:gap-6">
                  {(products as Product[]).map((product) => (
                    <ProductCard
                      key={product.id}
                      product={product}
                    />
                  ))}
                </div>

                {pagination.totalPages > 1 && (
                  <div className="mt-10">
                    <Pagination
                      currentPage={pagination.page}
                      totalPages={pagination.totalPages}
                    />
                  </div>
                )}
              </>
            )}
          </Suspense>
        </div>
      </div>
    </div>
  );
}