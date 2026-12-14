import Link from 'next/link';
import Image from 'next/image';
import { ArrowUpRight, Package } from 'lucide-react';

import { getCategories } from '@/services/category.service';

export const metadata = {
  title: 'Categories — ZKR',
  description: 'Explore our wide range of product categories.',
};

export default async function CategoriesPage() {
  const categories = await getCategories();

  return (
    <div className="container mx-auto px-4 py-12 md:py-16">
      <div className="max-w-2xl mb-10 pb-6 border-b border-border">
        <h1 className="font-editorial text-4xl md:text-5xl text-foreground mb-2">
          Categories
        </h1>
        <p className="text-sm md:text-base text-muted-foreground">
          Browse the catalog by department.
        </p>
      </div>

      {categories.length === 0 ? (
        <div className="text-center py-16 rounded-xl border border-border bg-card">
          <div className="mx-auto w-12 h-12 rounded-lg bg-secondary border border-border flex items-center justify-center mb-4">
            <Package className="w-5 h-5 text-muted-foreground" />
          </div>
          <p className="text-sm text-muted-foreground">No categories are available yet.</p>
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-5">
          {categories.map((cat: any) => (
            <Link
              key={cat.slug}
              href={`/products?category=${cat.slug}`}
              className="group rounded-xl border border-border bg-card p-6 transition-colors duration-200 hover:border-foreground/25 hover:shadow-premium flex flex-col"
            >
              <div className="w-11 h-11 rounded-lg bg-secondary border border-border text-primary flex items-center justify-center mb-5 overflow-hidden">
                {cat.image ? (
                  <Image src={cat.image} alt={cat.name} width={44} height={44} className="object-cover w-full h-full" />
                ) : (
                  <Package className="w-5 h-5" />
                )}
              </div>

              <h2 className="font-semibold text-base mb-1.5 text-foreground group-hover:text-primary transition-colors">
                {cat.name}
              </h2>
              <p className="text-sm text-muted-foreground mb-6 flex-1 line-clamp-2">
                {cat.description || `Browse ${cat.name} items`}
              </p>

              <div className="flex items-center justify-between pt-3 border-t border-border">
                <span className="text-xs text-muted-foreground tabular-price">
                  {cat._count.products} {cat._count.products === 1 ? 'item' : 'items'}
                </span>
                <ArrowUpRight className="w-4 h-4 text-muted-foreground group-hover:text-foreground transition-colors" />
              </div>
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}
