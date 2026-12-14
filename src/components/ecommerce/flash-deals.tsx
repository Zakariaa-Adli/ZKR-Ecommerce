import Link from 'next/link';
import { ProductCard } from '@/components/ecommerce/product-card';

export function FlashDeals({ products }: { products: any[] }) {
  if (products.length === 0) return null;

  return (
    <section className="py-16 md:py-20 border-y border-border bg-card">
      <div className="container mx-auto px-4">
        <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4 mb-8">
          <div>
            <h2 className="font-editorial text-3xl md:text-4xl text-foreground">
              Current markdowns
            </h2>
            <p className="text-sm text-muted-foreground mt-1">
              Items currently offered below their standard retail price
            </p>
          </div>

          <Link
            href="/products?sale=true"
            className="text-sm font-medium text-primary hover:underline underline-offset-4"
          >
            View all markdowns
          </Link>
        </div>

        <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-4 md:gap-6">
          {products.map((product: any) => (
            <ProductCard key={product.id} product={product} />
          ))}
        </div>
      </div>
    </section>
  );
}
