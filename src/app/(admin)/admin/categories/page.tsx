import Link from 'next/link';
import { redirect } from 'next/navigation';
import { Plus, Layers } from 'lucide-react';

import { adminListCategories } from '@/services/admin-category.service';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { DeleteCategoryButton } from '@/components/admin/delete-category-button';
import { getAuthenticatedUser } from '@/lib/authz';
import { hasPermission } from '@/lib/permissions';

export const metadata = {
  title: 'Categories — Admin — ZKR E-Commerce',
};

export default async function AdminCategoriesPage() {
  const user = await getAuthenticatedUser();
  if (!user || !hasPermission(user.role, 'catalog:read')) {
    redirect('/admin/orders');
  }

  const categories = (await adminListCategories()) as any[];
  const canWrite = hasPermission(user.role, 'catalog:write');

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div>
          <h1 className="text-3xl font-bold">Categories</h1>
          <p className="text-muted-foreground">
            {categories.length} total {categories.length === 1 ? 'category' : 'categories'}
          </p>
        </div>
        {canWrite && (
          <Button asChild>
            <Link href="/admin/categories/new">
              <Plus className="w-4 h-4" /> Add Category
            </Link>
          </Button>
        )}
      </div>

      {categories.length === 0 ? (
        <Card>
          <CardContent className="py-16 text-center">
            <Layers className="w-8 h-8 text-muted-foreground mx-auto mb-3" />
            <p className="text-muted-foreground">No categories yet.</p>
          </CardContent>
        </Card>
      ) : (
        <Card>
          <CardContent className="p-0 divide-y divide-border">
            {categories.map((category) => (
              <div key={category.id} className="flex items-center gap-4 px-5 py-4">
                <div className="h-10 w-10 rounded-xl bg-muted flex items-center justify-center shrink-0">
                  <Layers className="w-4 h-4 text-muted-foreground" />
                </div>

                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    {canWrite ? (
                      <Link
                        href={`/admin/categories/${category.id}/edit`}
                        className="font-medium text-foreground hover:text-primary transition-colors"
                      >
                        {category.name}
                      </Link>
                    ) : (
                      <span className="font-medium text-foreground">{category.name}</span>
                    )}
                    {!category.isActive && (
                      <Badge variant="outline" size="sm">Inactive</Badge>
                    )}
                  </div>
                  <p className="text-sm text-muted-foreground truncate">
                    /{category.slug}
                    {category.description ? ` · ${category.description}` : ''}
                  </p>
                </div>

                <div className="text-right hidden sm:block shrink-0">
                  <p className="text-sm font-medium text-foreground">
                    {category._count?.products ?? 0} products
                  </p>
                  <p className="text-xs text-muted-foreground">
                    Order {category.sortOrder}
                  </p>
                </div>

                {canWrite && (
                  <div className="flex items-center gap-1 shrink-0">
                    <Button variant="ghost" size="sm" asChild>
                      <Link href={`/admin/categories/${category.id}/edit`}>Edit</Link>
                    </Button>
                    <DeleteCategoryButton
                      categoryId={category.id}
                      categoryName={category.name}
                    />
                  </div>
                )}
              </div>
            ))}
          </CardContent>
        </Card>
      )}
    </div>
  );
}
