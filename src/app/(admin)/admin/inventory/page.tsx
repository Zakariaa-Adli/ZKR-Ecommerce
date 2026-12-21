import Link from 'next/link';
import { redirect } from 'next/navigation';
import { Database, Search } from 'lucide-react';

import { adminListInventory } from '@/services/admin-inventory.service';
import { formatPrice } from '@/lib/utils';
import { Card, CardContent } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { StockControl } from '@/components/admin/stock-control';
import { getAuthenticatedUser } from '@/lib/authz';
import { hasPermission } from '@/lib/permissions';

export const metadata = {
  title: 'Inventory — Admin — ZKR E-Commerce',
};

function stockBadge(stock: number) {
  if (stock <= 0) return { label: 'Out of stock', variant: 'destructive' as const };
  if (stock <= 5) return { label: 'Low stock', variant: 'outline' as const };
  return { label: 'In stock', variant: 'secondary' as const };
}

export default async function AdminInventoryPage({
  searchParams,
}: {
  searchParams: Promise<{ q?: string }>;
}) {
  const { q } = await searchParams;
  const user = await getAuthenticatedUser();
  if (!user || !hasPermission(user.role, 'catalog:read')) {
    redirect('/admin/orders');
  }

  const products = (await adminListInventory({ search: q })) as any[];
  const canWrite = hasPermission(user.role, 'catalog:write');

  const totalUnits = products.reduce((sum, product) => sum + product.stock, 0);
  const outOfStock = products.filter((product) => product.stock <= 0).length;
  const lowStock = products.filter(
    (product) => product.stock > 0 && product.stock <= 5
  ).length;

  const summary = [
    { label: 'Products tracked', value: products.length },
    { label: 'Total units', value: totalUnits.toLocaleString() },
    { label: 'Low stock', value: lowStock },
    { label: 'Out of stock', value: outOfStock },
  ];

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-3xl font-bold">Inventory</h1>
        <p className="text-muted-foreground">
          Review stock levels and adjust product quantities.
        </p>
      </div>

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        {summary.map((item) => (
          <Card key={item.label}>
            <CardContent className="py-4">
              <p className="text-xs font-medium text-muted-foreground uppercase tracking-wide">
                {item.label}
              </p>
              <p className="text-2xl font-bold mt-1">{item.value}</p>
            </CardContent>
          </Card>
        ))}
      </div>

      <form className="relative max-w-sm">
        <button
          type="submit"
          className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground"
          aria-label="Search inventory"
        >
          <Search className="w-4 h-4" />
        </button>
        <input
          type="text"
          name="q"
          aria-label="Search inventory by product name or SKU"
          defaultValue={q}
          placeholder="Search by name or SKU..."
          className="w-full h-10 pl-10 pr-3 rounded-xl border border-input bg-background text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        />
      </form>

      {products.length === 0 ? (
        <Card>
          <CardContent className="py-16 text-center">
            <Database className="w-8 h-8 text-muted-foreground mx-auto mb-3" />
            <p className="text-muted-foreground">No products found.</p>
          </CardContent>
        </Card>
      ) : (
        <Card>
          <CardContent className="p-0 divide-y divide-border">
            {products.map((product) => {
              const badge = stockBadge(product.stock);
              return (
                <div
                  key={product.id}
                  className="flex flex-col sm:flex-row sm:items-center gap-3 px-5 py-4"
                >
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      {canWrite ? (
                        <Link
                          href={`/admin/products/${product.id}/edit`}
                          className="font-medium text-foreground hover:text-primary transition-colors"
                        >
                          {product.name}
                        </Link>
                      ) : (
                        <span className="font-medium text-foreground">{product.name}</span>
                      )}
                      <Badge variant={badge.variant} size="sm">
                        {badge.label}
                      </Badge>
                      {!product.isActive && <Badge variant="outline" size="sm">Inactive</Badge>}
                    </div>
                    <p className="text-sm text-muted-foreground">
                      {product.sku} · {product.category?.name || 'Uncategorized'} ·{' '}
                      {formatPrice(Number(product.price))}
                    </p>
                  </div>

                  <div className="flex items-center gap-3 shrink-0">
                    <span className="text-xs text-muted-foreground w-14 text-right">
                      {product.stock} in stock
                    </span>
                    {canWrite ? (
                      <StockControl
                        key={`${product.id}-${product.stock}`}
                        productId={product.id}
                        productName={product.name}
                        stock={product.stock}
                      />
                    ) : null}
                  </div>
                </div>
              );
            })}
          </CardContent>
        </Card>
      )}
    </div>
  );
}
