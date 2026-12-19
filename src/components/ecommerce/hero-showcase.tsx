'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import Image from 'next/image';
import { useRouter } from 'next/navigation';
import { AnimatePresence, motion, PanInfo } from 'framer-motion';
import {
  ChevronLeft,
  ChevronRight,
  Star,
  Heart,
  Truck,
} from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { useCartStore } from '@/stores/cart.store';
import { useWishlistStore } from '@/stores/wishlist.store';
import { useRequireAuth } from '@/hooks/use-require-auth';
import { formatPrice, calculateDiscount } from '@/lib/utils';
import { toast } from 'sonner';

export type ShowcaseProduct = {
  id: string;
  name: string;
  slug: string;
  price: number;
  compareAtPrice?: number | null;
  images: Array<{ url: string }>;
  category?: { name: string; slug: string } | null;
  description?: string;
  isFeatured?: boolean;
  isNew?: boolean;
  stock?: number;
  variants?: Array<{ id: string }>;
  averageRating?: number;
  _count?: { ratings?: number };
};

const ROTATE_MS = 4500;

export function HeroShowcase({ products }: { products: ShowcaseProduct[] }) {
  const [index, setIndex] = useState(0);
  const [direction, setDirection] = useState(1);
  const [paused, setPaused] = useState(false);

  const router = useRouter();
  const addItem = useCartStore((s) => s.addItem);
  const { addItem: addWishlist, removeItem: removeWishlist, isInWishlist } = useWishlistStore();
  const requireAuth = useRequireAuth();

  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  const count = products.length;
  const product = products[index];
  const inWishlist = product ? isInWishlist(product.id) : false;

  const goTo = useCallback(
    (next: number) => {
      if (count === 0) return;
      setDirection(next > index || (index === count - 1 && next === 0) ? 1 : -1);
      setIndex(((next % count) + count) % count);
    },
    [count, index]
  );

  const goNext = useCallback(() => goTo(index + 1), [goTo, index]);
  const goPrev = useCallback(() => goTo(index - 1), [goTo, index]);

  // Autoplay (disabled when the visitor prefers reduced motion)
  useEffect(() => {
    if (paused || count <= 1) return;
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    timerRef.current = setInterval(() => {
      setDirection(1);
      setIndex((i) => (i + 1) % count);
    }, ROTATE_MS);
    return () => {
      if (timerRef.current) clearInterval(timerRef.current);
    };
  }, [paused, count]);

  // Preload the next image so rotation never shows a blank frame
  useEffect(() => {
    if (count <= 1) return;
    const nextProduct = products[(index + 1) % count];
    const src = nextProduct?.images?.[0]?.url;
    if (!src) return;
    const img = new window.Image();
    img.src = src;
  }, [index, count, products]);

  if (!product) return null;

  const image = product.images?.[0]?.url || '/og-image.jpg';
  const discount = calculateDiscount(product.price, product.compareAtPrice ?? null);
  const isDemo = product.id.startsWith('demo-');
  const rating = product.averageRating ?? 0;
  const reviewCount = product._count?.ratings ?? 0;
  const inStock = (product.stock ?? 1) > 0;
  const hasVariants = (product.variants?.length ?? 0) > 0;

  const handleDragEnd = (_: any, info: PanInfo) => {
    if (info.offset.x < -80) goNext();
    else if (info.offset.x > 80) goPrev();
  };

  const handleShopNow = () => {
    if (hasVariants) {
      router.push(`/products/${product.slug}`);
      return;
    }
    if (!requireAuth('add items to your cart')) return;
    addItem({
      productId: product.id,
      name: product.name,
      slug: product.slug,
      image,
      price: product.price,
      quantity: 1,
    });
    toast.success('Added to cart');
  };

  const handleWishlist = () => {
    if (!requireAuth('save items to your wishlist')) return;
    if (inWishlist) {
      removeWishlist(product.id);
      toast.success('Removed from wishlist');
    } else {
      addWishlist({
        productId: product.id,
        name: product.name,
        slug: product.slug,
        image,
        price: product.price,
      });
      toast.success('Added to wishlist');
    }
  };

  return (
    <div
      ref={containerRef}
      tabIndex={0}
      role="group"
      aria-roledescription="carousel"
      aria-label="Featured products. Use the left and right arrow keys to change slides."
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={() => setPaused(false)}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === 'ArrowRight') {
          e.preventDefault();
          goNext();
        }
        if (e.key === 'ArrowLeft') {
          e.preventDefault();
          goPrev();
        }
      }}
      className="relative rounded-2xl border border-border bg-card overflow-hidden shadow-premium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
    >
      <div className="relative overflow-hidden bg-secondary/40 min-h-[420px] md:min-h-[380px]">
        <AnimatePresence initial={false} custom={direction} mode="wait">
          <motion.div
            key={product.id}
            custom={direction}
            initial={{ opacity: 0, x: direction > 0 ? 32 : -32 }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: direction > 0 ? -32 : 32 }}
            transition={{ duration: 0.35, ease: [0.19, 1, 0.22, 1] }}
            drag="x"
            dragConstraints={{ left: 0, right: 0 }}
            dragElastic={0.15}
            onDragEnd={handleDragEnd}
            className="grid grid-cols-1 md:grid-cols-2 min-h-[420px] md:min-h-[380px] cursor-grab active:cursor-grabbing"
          >
            {/* Image */}
            <div className="relative h-64 md:h-full min-h-[240px] order-1 md:order-2 bg-secondary">
              <Image
                src={image}
                alt={product.name}
                fill
                priority={index === 0}
                sizes="(max-width: 768px) 100vw, 50vw"
                className="object-cover select-none"
                draggable={false}
              />

              <div className="absolute top-3.5 left-3.5 flex flex-col gap-1.5">
                {discount > 0 && (
                  <Badge variant="accent" size="sm">-{discount}%</Badge>
                )}
                {product.isNew && <Badge variant="success" size="sm">New</Badge>}
                {product.isFeatured && <Badge variant="secondary" size="sm">Featured</Badge>}
              </div>

              <button
                type="button"
                onClick={handleWishlist}
                aria-label={inWishlist ? 'Remove from wishlist' : 'Add to wishlist'}
                className="absolute top-3.5 right-3.5 h-9 w-9 rounded-lg bg-background/85 backdrop-blur-md border border-border flex items-center justify-center text-foreground hover:bg-background transition-colors"
              >
                <Heart className={`w-4 h-4 ${inWishlist ? 'fill-accent text-accent' : ''}`} />
              </button>
            </div>

            {/* Content */}
            <div className="relative order-2 md:order-1 p-6 md:p-8 flex flex-col justify-between gap-4 bg-card">
              <div className="space-y-2.5">
                {product.category?.name && (
                  <p className="text-xs text-muted-foreground font-medium">
                    {product.category.name}
                  </p>
                )}

                <h3 className="text-xl md:text-2xl font-semibold text-foreground leading-snug line-clamp-2">
                  {product.name}
                </h3>

                {product.description && (
                  <p className="text-sm text-muted-foreground line-clamp-2">
                    {product.description}
                  </p>
                )}

                <div className="flex items-center gap-3 pt-1">
                  {reviewCount > 0 && (
                    <div className="flex items-center gap-1 text-xs text-muted-foreground tabular-price">
                      <Star className="w-3.5 h-3.5 fill-warm text-warm" />
                      <span className="font-medium text-foreground">{rating.toFixed(1)}</span>
                      <span>({reviewCount})</span>
                    </div>
                  )}
                  <span className={`text-xs font-medium ${inStock ? 'text-emerald-700 dark:text-emerald-400' : 'text-accent'}`}>
                    {inStock ? 'In stock' : 'Out of stock'}
                  </span>
                </div>
              </div>

              <div className="space-y-4">
                <div className="flex items-baseline gap-2.5">
                  <span className="text-2xl font-semibold text-foreground tabular-price">
                    {formatPrice(product.price)}
                  </span>
                  {product.compareAtPrice && (
                    <span className="text-sm text-muted-foreground line-through tabular-price">
                      {formatPrice(product.compareAtPrice)}
                    </span>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2.5">
                  <Button
                    onClick={handleShopNow}
                    disabled={!hasVariants && !inStock}
                  >
                    {hasVariants ? 'Choose options' : 'Add to cart'}
                  </Button>

                  {isDemo ? (
                    <Button variant="outline" asChild>
                      <Link href={`/products?category=${product.category?.slug ?? ''}`}>
                        Browse category
                      </Link>
                    </Button>
                  ) : (
                    <Button variant="outline" asChild>
                      <Link href={`/products/${product.slug}`}>View details</Link>
                    </Button>
                  )}
                </div>
              </div>

              <div className="flex items-center gap-1.5 text-xs text-muted-foreground pt-1">
                <Truck className="w-3.5 h-3.5 text-primary" />
                Free shipping on orders over $100
              </div>
            </div>
          </motion.div>
        </AnimatePresence>

        {/* Prev / Next */}
        {count > 1 && (
          <>
            <button
              type="button"
              onClick={goPrev}
              aria-label="Previous product"
              className="absolute left-3 top-1/2 -translate-y-1/2 z-10 h-9 w-9 rounded-lg bg-background/85 backdrop-blur-md border border-border flex items-center justify-center text-foreground hover:bg-background shadow-sm transition-colors"
            >
              <ChevronLeft className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={goNext}
              aria-label="Next product"
              className="absolute right-3 top-1/2 -translate-y-1/2 z-10 h-9 w-9 rounded-lg bg-background/85 backdrop-blur-md border border-border flex items-center justify-center text-foreground hover:bg-background shadow-sm transition-colors"
            >
              <ChevronRight className="w-4 h-4" />
            </button>
          </>
        )}
      </div>

      {/* Pagination dots */}
      {count > 1 && (
        <div className="flex items-center justify-center gap-1.5 py-3 bg-card border-t border-border overflow-x-auto">
          {products.map((p, i) => (
            <button
              key={p.id}
              onClick={() => goTo(i)}
              aria-label={`Go to slide ${i + 1}`}
              className={`h-1.5 rounded-full transition-all duration-300 shrink-0 ${
                i === index ? 'w-6 bg-primary' : 'w-1.5 bg-foreground/20 hover:bg-foreground/30'
              }`}
            />
          ))}
        </div>
      )}
    </div>
  );
}
