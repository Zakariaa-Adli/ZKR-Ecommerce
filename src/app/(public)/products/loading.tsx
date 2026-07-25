import { ProductGridSkeleton } from '@/components/ecommerce/product-skeleton';
import { Skeleton } from '@/components/ui/skeleton';

export default function ProductsLoading() {
  return (
    <div className="container mx-auto px-4 py-8">
      <div className="grid lg:grid-cols-[280px_1fr] gap-8">
        <div className="hidden lg:block">
          <Skeleton className="h-96 rounded-xl" />
        </div>
        <div>
          <ProductGridSkeleton count={12} className="grid-cols-2 md:grid-cols-3 lg:grid-cols-3" />
        </div>
      </div>
    </div>
  );
}
