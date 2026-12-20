import Link from 'next/link';
import { redirect } from 'next/navigation';
import { ArrowLeft } from 'lucide-react';

import { getAuthenticatedUser } from '@/lib/authz';
import { hasPermission } from '@/lib/permissions';
import { CategoryForm } from '@/components/admin/category-form';

export const metadata = {
  title: 'New Category — Admin — ZKR E-Commerce',
};

export default async function NewCategoryPage() {
  const user = await getAuthenticatedUser();
  if (!user || !hasPermission(user.role, 'catalog:write')) {
    redirect('/admin/categories');
  }

  return (
    <div className="space-y-6">
      <Link
        href="/admin/categories"
        className="inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground transition-colors"
      >
        <ArrowLeft className="w-3.5 h-3.5" /> Back to categories
      </Link>
      <div>
        <h1 className="text-3xl font-bold">Add Category</h1>
        <p className="text-muted-foreground">Create a new storefront category.</p>
      </div>
      <CategoryForm />
    </div>
  );
}
