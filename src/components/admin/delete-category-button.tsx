'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Trash2, Loader2 } from 'lucide-react';
import { toast } from 'sonner';

import { deleteCategory } from '@/services/admin-category.service';
import { Button } from '@/components/ui/button';

export function DeleteCategoryButton({
  categoryId,
  categoryName,
}: {
  categoryId: string;
  categoryName: string;
}) {
  const router = useRouter();
  const [loading, setLoading] = useState(false);

  const handleDelete = async () => {
    if (!window.confirm(`Delete category "${categoryName}"?`)) return;

    setLoading(true);
    try {
      await deleteCategory(categoryId);
      toast.success('Category deleted');
      router.refresh();
    } catch (err: any) {
      toast.error(err?.message || 'Could not delete category');
    } finally {
      setLoading(false);
    }
  };

  return (
    <Button
      variant="ghost"
      size="icon"
      onClick={handleDelete}
      disabled={loading}
      aria-label={`Delete ${categoryName}`}
      className="text-accent hover:bg-accent/10 hover:text-accent"
    >
      {loading ? (
        <Loader2 className="w-4 h-4 animate-spin" />
      ) : (
        <Trash2 className="w-4 h-4" />
      )}
    </Button>
  );
}
