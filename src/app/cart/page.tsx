'use client';

import Link from 'next/link';
import Image from 'next/image';
import { useEffect, useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { Minus, Plus, Trash2, ShoppingBag, ArrowRight, Lock } from 'lucide-react';

import { useCartStore } from '@/stores/cart.store';
import { formatPrice } from '@/lib/utils';
import {
  calculateCartTotalsMinor,
  freeShippingRemainingMinor,
  FREE_SHIPPING_THRESHOLD_MINOR,
} from '@/lib/cart-totals';
import { moneyToMinorUnits } from '@/lib/checkout-idempotency';
import { getRecommendedProducts } from '@/services/product.service';
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { ProductRecommendations } from '@/components/ecommerce/product-recommendations';

export default function CartPage() {
  const items = useCartStore((state) => state.items);
  const removeItem = useCartStore((state) => state.removeItem);
  const updateQuantity = useCartStore((state) => state.updateQuantity);

  const [hydrated, setHydrated] = useState(false);
  const [recommended, setRecommended] = useState<any[]>([]);

  useEffect(() => {
    setHydrated(true);
  }, []);

  useEffect(() => {
    getRecommendedProducts(
      items.map((i) => i.productId),
      4
    ).then(setRecommended);
    // Only re-fetch when the set of product ids in the cart changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items.map((i) => i.productId).join(',')]);

  if (!hydrated) {
    return (
      <div
        className="max-w-6xl mx-auto py-10 md:py-14 px-4"
        aria-busy="true"
      >
        <div className="mb-8 pb-6 border-b border-border space-y-2">
          <div className="h-10 w-48 rounded-lg bg-muted animate-pulse" />
          <div className="h-4 w-28 rounded bg-muted animate-pulse" />
        </div>
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-8">
          <div className="lg:col-span-2 h-60 rounded-xl border border-border bg-card animate-pulse" />
          <div className="h-64 rounded-xl border border-border bg-card animate-pulse" />
        </div>
        <span className="sr-only">Loading your cart...</span>
      </div>
    );
  }

  const totals = calculateCartTotalsMinor(
    items.map((item) => ({
      unitPriceMinor: moneyToMinorUnits(item.price) ?? 0,
      quantity: item.quantity,
    }))
  );
  const subtotal = totals.subtotalMinor / 100;
  const shipping = totals.shippingMinor / 100;
  const tax = totals.taxMinor / 100;
  const total = totals.totalMinor / 100;

  if (items.length === 0) {
    return (
      <div className="min-h-[70vh] flex items-center justify-center px-4">
        <div className="text-center max-w-md rounded-xl border border-border bg-card p-8">
          <div className="mx-auto w-12 h-12 rounded-lg bg-secondary border border-border flex items-center justify-center mb-4">
            <ShoppingBag className="w-5 h-5 text-muted-foreground" />
          </div>
          <h1 className="font-editorial text-3xl text-foreground">Your cart is empty</h1>
          <p className="text-sm text-muted-foreground mt-2">
            Add items from the catalog to review quantities and shipping here.
          </p>
          <Button size="lg" className="mt-6" asChild>
            <Link href="/products">Browse catalog</Link>
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="max-w-6xl mx-auto py-10 md:py-14 px-4">
      <div className="mb-8 pb-6 border-b border-border flex items-center justify-between gap-4">
        <div>
          <h1 className="font-editorial text-4xl text-foreground">Shopping cart</h1>
          <p className="text-muted-foreground text-sm mt-1 tabular-price">
            {items.length} {items.length === 1 ? 'item' : 'items'} in your bag
          </p>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-8">
        {/* LEFT: ITEMS */}
        <div className="lg:col-span-2 space-y-3">
          <AnimatePresence initial={false}>
            {items.map((item) => (
              <motion.div
                key={item.id}
                layout
                initial={{ opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, x: -16 }}
                transition={{ duration: 0.2 }}
                className="flex items-center gap-4 rounded-xl border border-border bg-card p-4 transition-colors hover:border-foreground/20"
              >
                <div className="relative w-20 h-20 rounded-lg overflow-hidden border border-border bg-secondary shrink-0">
                  <Image
                    src={item.image}
                    alt={item.name}
                    fill
                    sizes="80px"
                    className="object-cover"
                  />
                </div>

                <div className="flex-1 min-w-0">
                  <h2 className="font-medium text-sm text-foreground line-clamp-1">{item.name}</h2>
                  <div className="flex items-baseline gap-2 mt-0.5">
                    <p className="text-sm text-foreground font-semibold tabular-price">
                      {formatPrice(item.price * item.quantity)}
                    </p>
                    {item.quantity > 1 && (
                      <p className="text-xs text-muted-foreground tabular-price">
                        ({formatPrice(item.price)} each)
                      </p>
                    )}
                  </div>

                  <div className="flex items-center gap-1 mt-2.5 w-fit rounded-lg border border-border bg-secondary/50 p-0.5">
                    <button
                      type="button"
                      onClick={() => updateQuantity(item.id, item.quantity - 1)}
                      className="h-7 w-7 rounded-md flex items-center justify-center text-muted-foreground hover:bg-background hover:text-foreground transition-colors"
                      aria-label="Decrease quantity"
                    >
                      <Minus className="w-3.5 h-3.5" />
                    </button>

                    <span className="min-w-[28px] text-center text-xs font-medium text-foreground tabular-price">
                      {item.quantity}
                    </span>

                    <button
                      type="button"
                      onClick={() => updateQuantity(item.id, item.quantity + 1)}
                      className="h-7 w-7 rounded-md flex items-center justify-center text-muted-foreground hover:bg-background hover:text-foreground transition-colors"
                      aria-label="Increase quantity"
                    >
                      <Plus className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => removeItem(item.id)}
                  className="shrink-0 h-9 w-9 rounded-lg flex items-center justify-center text-muted-foreground hover:text-destructive hover:bg-destructive/10 transition-colors"
                  aria-label={`Remove ${item.name}`}
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              </motion.div>
            ))}
          </AnimatePresence>
        </div>

        {/* RIGHT: SUMMARY */}
        <div className="lg:col-span-1">
          <Card className="sticky top-24">
            <CardHeader>
              <CardTitle className="text-base font-semibold">Order summary</CardTitle>
            </CardHeader>

            <CardContent className="space-y-3 text-sm">
              {totals.shippingMinor > 0 && (
                <div className="mb-2 space-y-1.5 pb-3 border-b border-border">
                  <p className="text-xs text-muted-foreground tabular-price">
                    Add <span className="text-foreground font-medium">{formatPrice(freeShippingRemainingMinor(totals.subtotalMinor) / 100)}</span> more for free shipping
                  </p>
                  <div className="h-1.5 rounded-full bg-secondary overflow-hidden">
                    <div
                      className="h-full rounded-full bg-primary transition-all duration-300"
                      style={{ width: `${Math.min(100, (totals.subtotalMinor / FREE_SHIPPING_THRESHOLD_MINOR) * 100)}%` }}
                    />
                  </div>
                </div>
              )}

              <div className="flex justify-between text-muted-foreground tabular-price">
                <span>Subtotal</span>
                <span className="text-foreground">{formatPrice(subtotal)}</span>
              </div>

              <div className="flex justify-between text-muted-foreground tabular-price">
                <span>Shipping</span>
                <span className="text-foreground">{shipping === 0 ? 'Free' : formatPrice(shipping)}</span>
              </div>

              <div className="flex justify-between text-muted-foreground tabular-price">
                <span>Estimated tax</span>
                <span className="text-foreground">{formatPrice(tax)}</span>
              </div>

              <div className="border-t border-border pt-3 flex justify-between items-baseline tabular-price">
                <span className="font-semibold text-foreground">Total</span>
                <span className="text-xl font-semibold text-foreground">{formatPrice(total)}</span>
              </div>

              <p className="flex items-center gap-1.5 text-xs text-muted-foreground pt-1">
                <Lock className="w-3.5 h-3.5" />
                Secure checkout via Stripe
              </p>
            </CardContent>

            <CardFooter className="flex flex-col gap-2">
              <Button size="lg" className="w-full" asChild>
                <Link href="/checkout">
                  Proceed to checkout
                  <ArrowRight className="w-4 h-4" />
                </Link>
              </Button>

              <Button variant="ghost" size="sm" className="w-full" asChild>
                <Link href="/products">Continue shopping</Link>
              </Button>
            </CardFooter>
          </Card>
        </div>
      </div>

      <div className="mt-16">
        <ProductRecommendations
          title="You might also like"
          products={recommended}
          compact
        />
      </div>
    </div>
  );
}
