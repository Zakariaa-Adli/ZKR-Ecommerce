import Link from 'next/link';
import Image from 'next/image';
import { ArrowUpRight, Package } from 'lucide-react';

import { getCategories } from '@/services/category.service';
import { matchDepartmentForCategory, zkrDepartments } from '@/lib/zkr-departments';
import { Badge } from '@/components/ui/badge';

export const metadata = {
  title: 'Categories',
  description: 'Explore ZKR Store departments and product categories.',
};

export default async function CategoriesPage() {
  const categories = await getCategories();

  const matchedIds = new Set(
    categories
      .map((cat: any) => matchDepartmentForCategory(cat.slug)?.id)
      .filter(Boolean)
  );

  const upcomingDepartments = zkrDepartments.filter((d) => !matchedIds.has(d.id));

  return (
    <div className="container mx-auto px-4 py-12 md:py-16 space-y-16">
      <div className="max-w-2xl pb-6 border-b border-border">
        <p className="text-xs font-medium text-primary mb-2">ZKR Catalog Architecture</p>
        <h1 className="font-editorial text-4xl md:text-5xl text-foreground mb-2">
          Departments & categories
        </h1>
        <p className="text-sm md:text-base text-muted-foreground">
          Browse active store categories or preview planned ZKR departments.
        </p>
      </div>

      {/* Live Database-Backed Categories */}
      <section className="space-y-6">
        <div className="flex items-baseline justify-between">
          <h2 className="font-editorial text-2xl md:text-3xl text-foreground">
            Active categories
          </h2>
          <span className="text-xs text-muted-foreground tabular-price">
            {categories.length} {categories.length === 1 ? 'category' : 'categories'} live
          </span>
        </div>

        {categories.length === 0 ? (
          <div className="text-center py-14 rounded-xl border border-border bg-card px-4">
            <div className="mx-auto w-11 h-11 rounded-lg bg-secondary border border-border flex items-center justify-center mb-3">
              <Package className="w-5 h-5 text-muted-foreground" />
            </div>
            <p className="text-sm font-medium text-foreground">No live categories in the database yet</p>
            <p className="text-xs text-muted-foreground mt-1 max-w-md mx-auto">
              Active categories appear here automatically once seeded in the backend database.
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-5">
            {categories.map((cat: any) => {
              const dept = matchDepartmentForCategory(cat.slug);
              const coverImage = cat.image || dept?.image;

              return (
                <Link
                  key={cat.slug}
                  href={`/products?category=${cat.slug}`}
                  className="group rounded-xl border border-border bg-card overflow-hidden transition-colors duration-200 hover:border-foreground/25 hover:shadow-premium flex flex-col"
                >
                  <div className="relative aspect-[16/10] bg-secondary overflow-hidden">
                    {coverImage ? (
                      <Image
                        src={coverImage}
                        alt={cat.name}
                        fill
                        sizes="(max-width: 640px) 100vw, (max-width: 1024px) 50vw, 25vw"
                        className="object-cover group-hover:scale-[1.03] transition-transform duration-300"
                      />
                    ) : (
                      <div className="h-full w-full flex items-center justify-center text-muted-foreground">
                        <Package className="w-6 h-6" />
                      </div>
                    )}
                  </div>

                  <div className="p-5 flex flex-col flex-1">
                    <h3 className="font-semibold text-base mb-1 text-foreground group-hover:text-primary transition-colors">
                      {cat.name}
                    </h3>
                    <p className="text-xs text-muted-foreground mb-4 flex-1 line-clamp-2">
                      {cat.description || dept?.subtitle || `Browse ${cat.name} items`}
                    </p>

                    <div className="flex items-center justify-between pt-3 border-t border-border">
                      <span className="text-xs text-muted-foreground tabular-price">
                        {cat._count.products} {cat._count.products === 1 ? 'item' : 'items'}
                      </span>
                      <ArrowUpRight className="w-4 h-4 text-muted-foreground group-hover:text-foreground transition-colors" />
                    </div>
                  </div>
                </Link>
              );
            })}
          </div>
        )}
      </section>

      {/* Planned ZKR Department Concept (Clearly Separated from Live DB Categories) */}
      {upcomingDepartments.length > 0 && (
        <section className="space-y-6 pt-8 border-t border-border">
          <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-2">
            <div>
              <h2 className="font-editorial text-2xl md:text-3xl text-foreground">
                ZKR department directory
              </h2>
              <p className="text-xs text-muted-foreground mt-1">
                Planned ZKR brand departments — awaiting backend category seeding
              </p>
            </div>
            <Badge variant="outline" size="sm">Catalog roadmap</Badge>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-5">
            {upcomingDepartments.map((dept) => (
              <div
                key={dept.id}
                className="rounded-xl border border-border bg-card overflow-hidden flex flex-col"
              >
                <div className="relative aspect-[16/10] bg-secondary overflow-hidden">
                  <Image
                    src={dept.image}
                    alt={dept.name}
                    fill
                    sizes="(max-width: 640px) 100vw, (max-width: 1024px) 50vw, 25vw"
                    className="object-cover"
                  />
                </div>
                <div className="p-5 flex flex-col flex-1">
                  <div className="flex items-center justify-between gap-2 mb-1">
                    <h3 className="font-semibold text-base text-foreground">{dept.name}</h3>
                    <Badge variant="secondary" size="sm">Pending</Badge>
                  </div>
                  <p className="text-xs text-muted-foreground flex-1 line-clamp-2">
                    {dept.subtitle}
                  </p>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
