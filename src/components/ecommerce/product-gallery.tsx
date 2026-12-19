'use client';

import { useState } from 'react';
import Image from 'next/image';
import { Badge } from '@/components/ui/badge';

type ProductImage = {
  id?: string;
  url: string;
  alt?: string | null;
};

type Props = {
  images: ProductImage[];
  productName: string;
  discount?: number;
};

export function ProductGallery({ images, productName, discount = 0 }: Props) {
  const safeImages =
    images?.length > 0 ? images : [{ url: '/og-image.jpg', alt: productName }];
  const [selectedIndex, setSelectedIndex] = useState(0);
  const activeImage = safeImages[selectedIndex] || safeImages[0];

  return (
    <div className="space-y-3">
      <div className="relative aspect-square rounded-xl overflow-hidden border border-border bg-secondary">
        <Image
          src={activeImage.url}
          alt={activeImage.alt || productName}
          fill
          sizes="(max-width: 768px) 100vw, 50vw"
          className="object-cover"
          priority
        />

        {discount > 0 && (
          <Badge variant="accent" className="absolute top-4 left-4 text-sm px-2.5 py-1">
            -{discount}%
          </Badge>
        )}
      </div>

      {safeImages.length > 1 && (
        <div className="grid grid-cols-4 gap-2.5">
          {safeImages.slice(0, 4).map((img, i) => {
            const isSelected = i === selectedIndex;
            return (
              <button
                key={img.id ?? i}
                type="button"
                onClick={() => setSelectedIndex(i)}
                aria-label={`View image ${i + 1} of ${productName}`}
                aria-pressed={isSelected}
                className={`relative aspect-square rounded-lg overflow-hidden bg-secondary border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                  isSelected
                    ? 'border-primary ring-2 ring-primary/30'
                    : 'border-border hover:border-foreground/30'
                }`}
              >
                <Image
                  src={img.url}
                  alt={img.alt || `${productName} thumbnail ${i + 1}`}
                  fill
                  className="object-cover"
                  sizes="150px"
                />
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
