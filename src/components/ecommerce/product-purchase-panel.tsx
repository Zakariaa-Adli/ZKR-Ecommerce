'use client';

import { useState } from 'react';
import { Check } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { AddToCartButton } from '@/components/ecommerce/add-to-cart-button';
import { BuyNowButton } from '@/components/ecommerce/buy-now-button';
import { WishlistButton } from '@/components/ecommerce/wishlist-button';
import { ShareButton } from '@/components/ecommerce/share-button';
import { formatPrice } from '@/lib/utils';

type Variant = {
  id: string;
  name: string;
  price: number | string;
  stock: number;
};

type Props = {
  productId: string;
  productName: string;
  productSlug: string;
  productImage: string;
  basePrice: number;
  baseStock: number;
  variants: Variant[];
  shareUrl: string;
};

export function ProductPurchasePanel({
  productId,
  productName,
  productSlug,
  productImage,
  basePrice,
  baseStock,
  variants,
  shareUrl,
}: Props) {
  const [selectedVariantId, setSelectedVariantId] = useState<string | null>(null);
  const hasVariants = variants.length > 0;
  const selectedVariant = variants.find((v) => v.id === selectedVariantId) || null;

  const effectivePrice = selectedVariant ? Number(selectedVariant.price) : basePrice;
  const effectiveStock = selectedVariant ? selectedVariant.stock : baseStock;
  // If the product has options, a specific one must be selected before it
  // can be added to the cart — otherwise there's no way to know which
  // variant's stock/price to charge.
  const mustSelectVariant = hasVariants && !selectedVariant;
  const outOfStock = !mustSelectVariant && effectiveStock === 0;

  return (
    <>
      {/* Stock */}
      <div className="flex items-center gap-2">
        {mustSelectVariant ? (
          <span className="text-muted-foreground font-medium">Select an option to see availability</span>
        ) : effectiveStock > 0 ? (
          <>
            <Check className="w-5 h-5 text-success" />
            <span className="text-success font-medium">
              In Stock ({effectiveStock} available)
            </span>
          </>
        ) : (
          <span className="text-destructive font-medium">Out of Stock</span>
        )}
      </div>

      {/* Variants */}
      {hasVariants && (
        <div className="space-y-2">
          <p className="font-medium">
            Options
            {selectedVariant && (
              <span className="ml-2 text-sm font-normal text-muted-foreground">
                {formatPrice(effectivePrice)}
              </span>
            )}
          </p>
          <div
            role="group"
            aria-label={`${productName} options`}
            className="flex flex-wrap gap-2"
          >
            {variants.map((variant) => (
              <Button
                key={variant.id}
                type="button"
                variant={selectedVariantId === variant.id ? 'default' : 'outline'}
                size="sm"
                disabled={variant.stock === 0}
                aria-pressed={selectedVariantId === variant.id}
                onClick={() =>
                  setSelectedVariantId((current) => (current === variant.id ? null : variant.id))
                }
              >
                {variant.name}
                {variant.stock === 0 && ' (Out of stock)'}
              </Button>
            ))}
          </div>
        </div>
      )}

      {/* Actions */}
      <div className="flex flex-wrap gap-3">
        <AddToCartButton
          productId={productId}
          variantId={selectedVariant?.id}
          productName={selectedVariant ? `${productName} — ${selectedVariant.name}` : productName}
          productSlug={productSlug}
          productImage={productImage}
          productPrice={effectivePrice}
          disabled={outOfStock || mustSelectVariant}
          disabledLabel={mustSelectVariant ? 'Add to Cart' : 'Out of Stock'}
        />

        <BuyNowButton
          productId={productId}
          variantId={selectedVariant?.id}
          productName={selectedVariant ? `${productName} — ${selectedVariant.name}` : productName}
          productSlug={productSlug}
          productImage={productImage}
          productPrice={effectivePrice}
          disabled={outOfStock || mustSelectVariant}
        />

        <WishlistButton
          productId={productId}
          productName={productName}
          productSlug={productSlug}
          productImage={productImage}
          productPrice={basePrice}
        />

        <ShareButton title={productName} url={shareUrl} />
      </div>
    </>
  );
}
