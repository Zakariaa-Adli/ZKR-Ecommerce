import { ProductDetailSkeleton } from '@/components/ecommerce/product-skeleton';

export default function ProductDetailLoading() {
  return (
    <div className="container mx-auto px-4 py-8">
      <ProductDetailSkeleton />
    </div>
  );
}
