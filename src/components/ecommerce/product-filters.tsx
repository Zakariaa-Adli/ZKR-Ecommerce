'use client';

import { useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';

type Category = { id: string; slug: string; name: string; _count: { products: number } };
type Brand = { id: string; slug: string; name: string; _count: { products: number } };

type Props = {
  categories?: Category[];
  brands?: Brand[];
};

export function ProductFilters({ categories = [], brands = [] }: Props) {
  const router = useRouter();
  const searchParams = useSearchParams();

  const [search, setSearch] = useState(searchParams.get('search') || '');
  const [minPrice, setMinPrice] = useState(searchParams.get('minPrice') || '');
  const [maxPrice, setMaxPrice] = useState(searchParams.get('maxPrice') || '');

  const activeCategory = searchParams.get('category') || '';
  const activeBrand = searchParams.get('brand') || '';
  const onSale = searchParams.get('sale') === 'true';
  const featured = searchParams.get('featured') === 'true';
  const isNew = searchParams.get('new') === 'true';

  const updateFilter = (key: string, value: string) => {
    const params = new URLSearchParams(searchParams.toString());
    if (value) params.set(key, value);
    else params.delete(key);
    params.delete('page');
    router.push(`/products?${params.toString()}`);
  };

  const toggleFilter = (key: string, value: string) => {
    const isActive = searchParams.get(key) === value;
    updateFilter(key, isActive ? '' : value);
  };

  const applyPriceRange = () => {
    const params = new URLSearchParams(searchParams.toString());
    if (minPrice) params.set('minPrice', minPrice);
    else params.delete('minPrice');
    if (maxPrice) params.set('maxPrice', maxPrice);
    else params.delete('maxPrice');
    params.delete('page');
    router.push(`/products?${params.toString()}`);
  };

  const hasActiveFilters =
    !!searchParams.get('search') ||
    !!activeCategory ||
    !!activeBrand ||
    !!searchParams.get('minPrice') ||
    !!searchParams.get('maxPrice') ||
    onSale ||
    featured ||
    isNew;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-lg">Filters</CardTitle>
      </CardHeader>
      <CardContent className="space-y-5">
        <div>
          <Label htmlFor="filter-search" className="text-xs font-medium text-muted-foreground">
            Search
          </Label>
          <Input
            id="filter-search"
            className="mt-1.5"
            type="search"
            placeholder="Search catalog"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onBlur={() => updateFilter('search', search)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                updateFilter('search', search);
              }
            }}
          />
        </div>

        <div>
          <Label htmlFor="filter-sort" className="text-xs font-medium text-muted-foreground">
            Sort by
          </Label>
          <select
            id="filter-sort"
            className="w-full h-10 mt-1.5 px-3 py-2 rounded-lg border border-input bg-background text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            value={searchParams.get('sort') || 'newest'}
            onChange={(e) => updateFilter('sort', e.target.value)}
          >
            <option value="newest">Newest</option>
            <option value="price_asc">Price: Low to High</option>
            <option value="price_desc">Price: High to Low</option>
            <option value="popular">Most Popular</option>
            <option value="rating">Most Reviewed</option>
          </select>
        </div>

        {categories.length > 0 && (
          <div>
            <Label>Category</Label>
            <div className="mt-2 space-y-2 max-h-48 overflow-y-auto pr-1">
              {categories.map((cat) => (
                <label
                  key={cat.slug}
                  className="flex items-center justify-between gap-2 text-sm cursor-pointer group"
                >
                  <span className="flex items-center gap-2">
                    <Checkbox
                      checked={activeCategory === cat.slug}
                      onCheckedChange={() => toggleFilter('category', cat.slug)}
                    />
                    <span className="text-foreground/90 group-hover:text-foreground transition-colors">
                      {cat.name}
                    </span>
                  </span>
                  <span className="text-xs text-muted-foreground">{cat._count.products}</span>
                </label>
              ))}
            </div>
          </div>
        )}

        {brands.length > 0 && (
          <div>
            <Label>Brand</Label>
            <div className="mt-2 space-y-2 max-h-48 overflow-y-auto pr-1">
              {brands.map((brand) => (
                <label
                  key={brand.slug}
                  className="flex items-center justify-between gap-2 text-sm cursor-pointer group"
                >
                  <span className="flex items-center gap-2">
                    <Checkbox
                      checked={activeBrand === brand.slug}
                      onCheckedChange={() => toggleFilter('brand', brand.slug)}
                    />
                    <span className="text-foreground/90 group-hover:text-foreground transition-colors">
                      {brand.name}
                    </span>
                  </span>
                  <span className="text-xs text-muted-foreground">{brand._count.products}</span>
                </label>
              ))}
            </div>
          </div>
        )}

        <div>
          <Label>Price range</Label>
          <div className="mt-1 flex items-center gap-2">
            <Input
              type="number"
              min={0}
              aria-label="Minimum price"
              placeholder="Min"
              value={minPrice}
              onChange={(e) => setMinPrice(e.target.value)}
              onBlur={applyPriceRange}
              onKeyDown={(e) => e.key === 'Enter' && applyPriceRange()}
            />
            <span className="text-muted-foreground text-sm">–</span>
            <Input
              type="number"
              min={0}
              aria-label="Maximum price"
              placeholder="Max"
              value={maxPrice}
              onChange={(e) => setMaxPrice(e.target.value)}
              onBlur={applyPriceRange}
              onKeyDown={(e) => e.key === 'Enter' && applyPriceRange()}
            />
          </div>
        </div>

        <label className="flex items-center gap-2 text-sm cursor-pointer">
          <Checkbox checked={onSale} onCheckedChange={() => toggleFilter('sale', 'true')} />
          <span className="text-foreground/90">On sale</span>
        </label>

        {(featured || isNew) && (
          <p className="rounded-lg bg-secondary/60 px-3 py-2 text-xs text-muted-foreground">
            Showing {featured ? 'featured' : 'new'} products only.
          </p>
        )}

        {hasActiveFilters && (
          <Button
            variant="outline"
            className="w-full"
            onClick={() => {
              setSearch('');
              setMinPrice('');
              setMaxPrice('');
              router.push('/products');
            }}
          >
            Clear all filters
          </Button>
        )}
      </CardContent>
    </Card>
  );
}
