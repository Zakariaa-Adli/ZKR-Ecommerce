import Link from 'next/link';
import { notFound } from 'next/navigation';
import {
  Star,
  Truck,
  Shield,
  RefreshCw,
} from 'lucide-react';

import { getProductBySlug } from '@/services/product.service';
import { ProductGallery } from '@/components/ecommerce/product-gallery';
import { ProductPurchasePanel } from '@/components/ecommerce/product-purchase-panel';
import { ReviewsSection } from '@/components/ecommerce/reviews-section';
import { ProductRecommendations } from '@/components/ecommerce/product-recommendations';
import { RecentlyViewed, RecentlyViewedTracker } from '@/components/ecommerce/recently-viewed';
import { Badge } from '@/components/ui/badge';
import { formatPrice, calculateDiscount } from '@/lib/utils';

type ProductImage = {
  id: string;
  url: string;
  alt?: string | null;
};

type ProductVariant = {
  id: string;
  name: string;
  price: number | string;
  stock: number;
};

type RelatedProduct = {
  id: string;
  name: string;
  slug: string;
  price: number | string;
};

type ProductReview = {
  id: string;
  content: string;
  rating: number;
  isVerified: boolean;
  createdAt: string | Date;
  user: { name: string | null } | null;
};

type ProductWithTypes = {
  id: string;
  name: string;
  slug: string;
  price: number | string;
  compareAtPrice?: number | string | null;
  stock: number;

  shortDescription?: string | null;
  description?: string | null;

  images: ProductImage[];
  variants: ProductVariant[];
  related: RelatedProduct[];
  reviews: ProductReview[];

  category: {
    name: string;
    slug: string;
  };

  brand?: {
    name: string;
  } | null;

  avgRating: number;
  ratings: { id?: string }[];
};

type Props = {
  params: Promise<{ slug: string }>;
};

export async function generateMetadata({ params }: Props) {
  const { slug } = await params;
  const product = await getProductBySlug(slug);
  if (!product) return {};

  return {
    title: `${product.name} — ZKR E-Commerce`,
    description: product.shortDescription || product.description,
  };
}

export default async function ProductPage({ params }: Props) {
  const { slug } = await params;
  const product = (await getProductBySlug(
    slug
  )) as ProductWithTypes | null;

  if (!product) notFound();

  const discount = calculateDiscount(
    Number(product.price),
    product.compareAtPrice ? Number(product.compareAtPrice) : null
  );

  const mainImage = product.images?.[0]?.url || '/og-image.jpg';

  return (
    <div className="container mx-auto px-4 py-8 md:py-12">
      {/* Breadcrumbs */}
      <nav aria-label="Breadcrumb" className="flex items-center gap-2 text-xs text-muted-foreground mb-8 overflow-x-auto whitespace-nowrap">
        <Link href="/" className="hover:text-foreground transition-colors">
          Home
        </Link>
        <span aria-hidden="true">/</span>
        <Link href="/products" className="hover:text-foreground transition-colors">
          Products
        </Link>
        <span aria-hidden="true">/</span>
        <Link
          href={`/products?category=${product.category.slug}`}
          className="hover:text-foreground transition-colors"
        >
          {product.category.name}
        </Link>
        <span aria-hidden="true">/</span>
        <span className="text-foreground font-medium truncate">{product.name}</span>
      </nav>

      <div className="grid lg:grid-cols-2 gap-10 lg:gap-14 mb-16">
        {/* Images */}
        <ProductGallery
          images={product.images}
          productName={product.name}
          discount={discount}
        />

        {/* Info */}
        <div className="space-y-6">
          <div>
            <div className="flex items-center gap-2 text-xs text-muted-foreground mb-2">
              <span>{product.category.name}</span>
              {product.brand && (
                <>
                  <span aria-hidden="true">·</span>
                  <span>{product.brand.name}</span>
                </>
              )}
            </div>
            <h1 className="font-editorial text-3xl md:text-4xl lg:text-5xl text-foreground leading-[1.08]">
              {product.name}
            </h1>
          </div>

          {/* Rating */}
          {product.ratings.length > 0 ? (
            <div className="flex items-center gap-2.5">
              <div className="flex gap-0.5" role="img" aria-label={`${product.avgRating.toFixed(1)} out of 5 stars`}>
                {Array.from({ length: 5 }).map((_, i: number) => (
                  <Star
                    key={i}
                    className={`w-4 h-4 ${
                      i < Math.round(product.avgRating)
                        ? 'fill-warm text-warm'
                        : 'text-muted-foreground/40'
                    }`}
                  />
                ))}
              </div>
              <span className="text-sm text-muted-foreground tabular-price">
                {product.avgRating.toFixed(1)} ({product.ratings.length} {product.ratings.length === 1 ? 'review' : 'reviews'})
              </span>
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">No reviews yet</p>
          )}

          {/* Price */}
          <div className="flex items-baseline gap-3 pb-2 border-b border-border">
            <span className="text-3xl font-semibold text-foreground tabular-price">
              {formatPrice(Number(product.price))}
            </span>

            {product.compareAtPrice && (
              <>
                <span className="text-lg text-muted-foreground line-through tabular-price">
                  {formatPrice(Number(product.compareAtPrice))}
                </span>

                <Badge variant="accent">
                  Save {formatPrice(Number(product.compareAtPrice) - Number(product.price))}
                </Badge>
              </>
            )}
          </div>

          <p className="text-sm md:text-base text-muted-foreground leading-relaxed">
            {product.shortDescription || product.description}
          </p>

          <ProductPurchasePanel
            productId={product.id}
            productName={product.name}
            productSlug={product.slug}
            productImage={mainImage}
            basePrice={Number(product.price)}
            baseStock={product.stock}
            variants={product.variants}
            shareUrl={`${process.env.NEXT_PUBLIC_APP_URL || ''}/products/${product.slug}`}
          />

          {/* Features */}
          <div className="grid grid-cols-3 gap-4 pt-6 border-t border-border">
            {[
              {
                icon: Truck,
                label: 'Free shipping',
                desc: 'Orders over $100',
              },
              {
                icon: Shield,
                label: 'Secure payment',
                desc: 'Secure checkout',
              },
              {
                icon: RefreshCw,
                label: 'Easy returns',
                desc: '30-day window',
              },
            ].map((feature, i: number) => (
              <div key={i} className="space-y-1">
                <feature.icon className="w-4 h-4 text-primary" />
                <p className="text-xs font-medium text-foreground">{feature.label}</p>
                <p className="text-xs text-muted-foreground">
                  {feature.desc}
                </p>
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* Description */}
      {product.description && (
        <section className="mb-16 pt-10 border-t border-border">
          <h2 className="font-editorial text-2xl md:text-3xl mb-4">Product details</h2>
          <div className="max-w-2xl text-sm md:text-base text-muted-foreground leading-relaxed">
            <p>{product.description}</p>
          </div>
        </section>
      )}

      {/* Reviews */}
      <ReviewsSection
        productId={product.id}
        reviews={product.reviews ?? []}
        avgRating={product.avgRating}
        totalRatings={product.reviews?.length ?? 0}
      />

      {/* Related Products — real same-category products from the database. */}
      <div className="mt-16">
        <ProductRecommendations title="Related Products" products={product.related} />
      </div>

      {/* Recently Viewed — client-only, from this visitor's browsing history */}
      <div className="mt-16">
        <RecentlyViewed excludeId={product.id} />
      </div>

      <RecentlyViewedTracker
        item={{
          id: product.id,
          name: product.name,
          slug: product.slug,
          image: mainImage,
          price: Number(product.price),
          compareAtPrice: product.compareAtPrice ? Number(product.compareAtPrice) : null,
          category: product.category,
        }}
      />
    </div>
  );
}