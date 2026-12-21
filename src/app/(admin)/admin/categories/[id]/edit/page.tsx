import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { ArrowLeft } from 'lucide-react';

import { adminGetCategory } from '@/services/admin-category.service';
import { getAuthenticatedUser } from '@/lib/authz';
import { hasPermission } from '@/lib/permissions';
import { CategoryForm } from '@/components/admin/category-form';

export const metadata = {
  title: 'Edit Category — Admin — ZKR E-Commerce',
};

export default async function EditCategoryPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const user = await getAuthenticatedUser();
  if (!user || !hasPermission(user.role, 'catalog:write')) {
    redirect('/admin/categories');
  }

  const category = await adminGetCategory(id).catch(() => null);
  if (!category) notFound();

  return (
    <div className="space-y-6">
      <Link
        href="/admin/categories"
        className="inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground transition-colors"
      >
        <ArrowLeft className="w-3.5 h-3.5" /> Back to categories
      </Link>
      <div>
        <h1 className="text-3xl font-bold">Edit Category</h1>
        <p className="text-muted-foreground">{category.name}</p>
      </div>
      <CategoryForm
        categoryId={category.id}
        defaultValues={{
          name: category.name,
          description: category.description || '',
          sortOrder: category.sortOrder,
          isActive: category.isActive,
        }}
      />
    </div>
  );
}
