'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { useForm, Controller } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { Loader2, Save } from 'lucide-react';
import { toast } from 'sonner';

import {
  categoryAdminSchema,
  type CategoryAdminFormInput,
  type CategoryAdminInput,
} from '@/lib/validations';
import { createCategory, updateCategory } from '@/services/admin-category.service';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Checkbox } from '@/components/ui/checkbox';
import { Card, CardContent } from '@/components/ui/card';

const textareaClass =
  'flex w-full rounded-xl border border-input bg-background px-3 py-2 text-sm ring-offset-background placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 min-h-[90px]';

export function CategoryForm({
  categoryId,
  defaultValues,
}: {
  categoryId?: string;
  defaultValues?: Partial<CategoryAdminInput>;
}) {
  const router = useRouter();
  const [loading, setLoading] = useState(false);

  const {
    register,
    handleSubmit,
    control,
    formState: { errors },
  } = useForm<CategoryAdminFormInput, unknown, CategoryAdminInput>({
    resolver: zodResolver(categoryAdminSchema),
    defaultValues: {
      isActive: true,
      sortOrder: 0,
      ...defaultValues,
    },
  });

  const onSubmit = async (data: CategoryAdminInput) => {
    setLoading(true);
    try {
      if (categoryId) {
        await updateCategory(categoryId, data);
        toast.success('Category updated');
      } else {
        await createCategory(data);
        toast.success('Category created');
      }
      router.push('/admin/categories');
      router.refresh();
    } catch (err: any) {
      toast.error(err?.message || 'Something went wrong. Please try again.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <form onSubmit={handleSubmit(onSubmit)} className="space-y-6 max-w-2xl">
      <Card>
        <CardContent className="pt-6 space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="category-name">Category Name</Label>
            <Input
              id="category-name"
              {...register('name')}
              placeholder="e.g. Audio & Headphones"
              aria-invalid={!!errors.name}
            />
            {errors.name && (
              <p role="alert" className="text-xs text-accent">
                {errors.name.message}
              </p>
            )}
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="category-description">Description</Label>
            <textarea
              id="category-description"
              {...register('description')}
              className={textareaClass}
              placeholder="Short description shown on the categories page"
            />
          </div>

          <div className="grid sm:grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <Label htmlFor="category-sortOrder">Sort Order</Label>
              <Input
                id="category-sortOrder"
                type="number"
                min={0}
                {...register('sortOrder')}
                aria-invalid={!!errors.sortOrder}
              />
              {errors.sortOrder && (
                <p role="alert" className="text-xs text-accent">
                  {errors.sortOrder.message}
                </p>
              )}
            </div>
            <div className="flex items-end pb-2">
              <Controller
                name="isActive"
                control={control}
                render={({ field: { value, onChange } }) => (
                  <label className="flex items-center gap-2 text-sm cursor-pointer">
                    <Checkbox checked={value} onCheckedChange={onChange} />
                    Active (visible in the storefront)
                  </label>
                )}
              />
            </div>
          </div>
        </CardContent>
      </Card>

      <div className="flex gap-3">
        <Button type="submit" disabled={loading}>
          {loading ? (
            <Loader2 className="w-4 h-4 animate-spin" />
          ) : (
            <Save className="w-4 h-4" />
          )}
          {categoryId ? 'Save Changes' : 'Create Category'}
        </Button>
        <Button
          type="button"
          variant="outline"
          onClick={() => router.push('/admin/categories')}
        >
          Cancel
        </Button>
      </div>
    </form>
  );
}
