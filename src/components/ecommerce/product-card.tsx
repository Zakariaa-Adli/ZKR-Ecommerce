'use client';

import { memo } from 'react';
import Link from 'next/link';
import Image from 'next/image';
import { Heart, ShoppingCart, Star, Eye, Scale } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { useCartStore } from '@/stores/cart.store';
import { useWishlistStore } from '@/stores/wishlist.store';
import { useCompareStore } from '@/stores/compare.store';
import { useRequireAuth } from '@/hooks/use-require-auth';
import { formatPrice, calculateDiscount } from '@/lib/utils';
import { toast } from 'sonner';

type Product = {
  id: string;
  name: string;
  slug: string;

  price: number | string | { toNumber: () => number };

  compareAtPrice?: number | string | { toNumber: () => number } | null;

  images?: Array<{ url: string }> | string[];

  category?: {
    name: string;
    slug: string;
  } | null;

  isFeatured?: boolean;
  isNew?: boolean;
  stock?: number;
  variants?: Array<{ id: string; stock?: number }>;

  _count?: {
    ratings?: number;
  };

  averageRating?: number;
};

type ProductCardProps = {
  product: Product;
};

function ProductCardInner({ product }: ProductCardProps) {
  const addItem = useCartStore((state) => state.addItem);
  const requireAuth = useRequireAuth();

  const { addItem: addWishlist, removeItem: removeWishlist, isInWishlist } =
    useWishlistStore();

  const { addItem: addCompare, removeItem: removeCompare, isComparing } =
    useCompareStore();

  const inWishlist = isInWishlist(product.id);
  const inCompare = isComparing(product.id);

  const priceNum =
    typeof product.price === 'number'
      ? product.price
      : typeof product.price === 'string'
      ? Number(product.price)
      : product.price.toNumber();

  const compareAtPriceNum = product.compareAtPrice
    ? typeof product.compareAtPrice === 'number'
      ? product.compareAtPrice
      : typeof product.compareAtPrice === 'string'
      ? Number(product.compareAtPrice)
      : product.compareAtPrice.toNumber()
    : null;

  const discount = calculateDiscount(priceNum, compareAtPriceNum);

  // ✅ FIXED IMAGE LOGIC
  const getImage = (): string => {
    const first = product.images?.[0];

    if (!first) return '/products/iphone15.jpg';

    const url = typeof first === 'string' ? first : first.url;

    // Return the actual URL if it exists
    if (url) return url;

    return '/products/iphone15.jpg';
  };

  const image = getImage();

  const handleAddToCart = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.preventDefault();
    e.stopPropagation();

    if (!requireAuth('add items to your cart')) return;

    addItem({
      productId: product.id,
      name: product.name,
      slug: product.slug,
      image,
      price: priceNum,
      quantity: 1,
    });

    toast.success('Added to cart');
  };

  const handleToggleWishlist = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.preventDefault();
    e.stopPropagation();

    if (isDemo) {
      toast.info('This is a preview item — browse the category to save real products.');
      return;
    }

    if (!requireAuth('save items to your wishlist')) return;

    if (inWishlist) {
      void removeWishlist(product.id);
      toast.success('Removed from wishlist');
    } else {
      void addWishlist({
        productId: product.id,
        name: product.name,
        slug: product.slug,
        image,
        price: priceNum,
      });

      toast.success('Added to wishlist');
    }
  };

  const handleToggleCompare = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.preventDefault();
    e.stopPropagation();

    if (inCompare) {
      removeCompare(product.id);
      toast.success('Removed from compare');
    } else {
      addCompare({
        productId: product.id,
        name: product.name,
        slug: product.slug,
        image,
        price: priceNum,
        category: product.category?.name,
        averageRating: rating,
        stock: product.stock,
      });
      toast.success('Added to compare', {
        action: { label: 'View', onClick: () => (window.location.href = '/compare') },
      });
    }
  };

  const reviewCount = product._count?.ratings || 0;
  // Never invent a rating. Products without reviews show no stars.
  const rating = reviewCount > 0 ? Number(product.averageRating) || 0 : 0;

  const hasVariants = (product.variants?.length ?? 0) > 0;
  const lowStock = !hasVariants && typeof product.stock === 'number' && product.stock > 0 && product.stock <= 5;
  const outOfStock = !hasVariants && typeof product.stock === 'number' && product.stock <= 0;

  // Demo-catalog items (used to pad Trending/Related/Recommendations before
  // the database has enough real products) don't reliably have a matching
  // /products/[slug] page — send those to a filtered browse view instead of
  // a link that 404s.
  const isDemo = product.id.startsWith('demo-');
  const detailHref = isDemo
    ? `/products${product.category?.slug ? `?category=${product.category.slug}` : ''}`
    : `/products/${product.slug}`;

  return (
    <div className="group relative rounded-xl border border-border bg-card p-3 transition-colors duration-200 hover:border-foreground/20 hover:shadow-premium">
      <div className="relative aspect-square rounded-lg overflow-hidden bg-secondary mb-3">
        <Link href={detailHref} className="block h-full w-full">
          <Image
            src={image}
            alt={product.name}
            fill
            sizes="(max-width:768px) 50vw,25vw"
            className="object-cover group-hover:scale-[1.03] transition-transform duration-300 ease-out"
          />
        </Link>

        <div className="absolute top-2.5 left-2.5 flex flex-col gap-1.5">
          {discount > 0 && (
            <Badge variant="accent" size="sm">
              -{discount}%
            </Badge>
          )}

          {product.isNew && (
            <Badge variant="success" size="sm">
              New
            </Badge>
          )}

          {product.isFeatured && <Badge variant="secondary" size="sm">Featured</Badge>}

          {lowStock && (
            <Badge variant="warning" size="sm">
              Only {product.stock} left
            </Badge>
          )}

          {outOfStock && (
            <Badge variant="outline" size="sm">
              Out of stock
            </Badge>
          )}
        </div>

        <div className="absolute top-2.5 right-2.5 flex flex-col gap-1.5 opacity-100 md:opacity-0 md:group-hover:opacity-100 md:focus-within:opacity-100 transition-opacity duration-200">
          <Button
            size="icon"
            variant="glass"
            className="h-8 w-8 rounded-lg"
            onClick={handleToggleWishlist}
            aria-label={inWishlist ? 'Remove from wishlist' : 'Add to wishlist'}
          >
            <Heart
              className={`w-4 h-4 ${
                inWishlist ? 'fill-accent text-accent' : ''
              }`}
            />
          </Button>

          <Button
            size="icon"
            variant="glass"
            className="h-8 w-8 rounded-lg"
            asChild
          >
            <Link href={detailHref} aria-label={`View ${product.name}`}>
              <Eye className="w-4 h-4" />
            </Link>
          </Button>

          <Button
            size="icon"
            variant="glass"
            className="h-8 w-8 rounded-lg"
            onClick={handleToggleCompare}
            aria-label={inCompare ? 'Remove from compare' : 'Add to compare'}
          >
            <Scale className={`w-4 h-4 ${inCompare ? 'text-primary' : ''}`} />
          </Button>
        </div>

        <div className="absolute bottom-2.5 left-2.5 right-2.5 opacity-100 md:opacity-0 md:group-hover:opacity-100 md:focus-within:opacity-100 transition-opacity duration-200">
          {hasVariants ? (
            <Button size="sm" className="w-full shadow-sm" asChild>
              <Link href={detailHref}>Choose options</Link>
            </Button>
          ) : (
            <Button
              size="sm"
              className="w-full shadow-sm"
              onClick={handleAddToCart}
              disabled={outOfStock}
            >
              <ShoppingCart className="w-3.5 h-3.5" />
              {outOfStock ? 'Unavailable' : 'Add to cart'}
            </Button>
          )}
        </div>
      </div>

      <Link href={detailHref} className="block focus:outline-none">
        <div className="space-y-1 px-0.5">
          {product.category?.name && (
            <p className="text-xs text-muted-foreground">
              {product.category.name}
            </p>
          )}

          <h3 className="font-medium text-sm text-foreground line-clamp-1 group-hover:text-primary transition-colors">
            {product.name}
          </h3>

          <div className="flex items-baseline justify-between gap-2 pt-0.5">
            <div className="flex items-baseline gap-2">
              <span className="font-semibold text-sm text-foreground tabular-price">
                {formatPrice(priceNum)}
              </span>

              {compareAtPriceNum && (
                <span className="text-xs text-muted-foreground line-through tabular-price">
                  {formatPrice(compareAtPriceNum)}
                </span>
              )}
            </div>

            {reviewCount > 0 && (
              <div className="flex items-center gap-1 text-xs text-muted-foreground tabular-price">
                <Star className="w-3 h-3 fill-warm text-warm" />
                <span className="text-foreground/90 font-medium">{rating.toFixed(1)}</span>
                <span>({reviewCount})</span>
              </div>
            )}
          </div>
        </div>
      </Link>
    </div>
  );
}

export const ProductCard = memo(ProductCardInner);