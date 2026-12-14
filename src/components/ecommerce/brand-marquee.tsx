const featuredMakers = ['Apple', 'Sony', 'Nike', 'Ray-Ban', 'ZKR Tech', 'ZKR Audio', 'ZKR Home', 'ZKR Lifestyle'];

export function BrandMarquee() {
  return (
    <div className="border-b border-border bg-secondary/30">
      <div className="container mx-auto px-4 py-4">
        <div className="flex flex-wrap items-center justify-between gap-x-8 gap-y-2">
          <span className="text-xs font-medium text-muted-foreground">
            Catalog lines
          </span>
          <div className="flex flex-wrap items-center gap-x-6 gap-y-1.5">
            {featuredMakers.map((brand) => (
              <span
                key={brand}
                className="text-sm font-medium text-foreground/75 tracking-tight"
              >
                {brand}
              </span>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
