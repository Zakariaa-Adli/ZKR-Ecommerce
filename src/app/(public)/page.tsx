import type { Metadata } from "next";
import Link from 'next/link';
import Image from 'next/image';
import { Truck, Shield, RefreshCw, Headphones, Star } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { ProductCard } from '@/components/ecommerce/product-card';
import { HeroShowcase } from '@/components/ecommerce/hero-showcase';
import { BrandMarquee } from '@/components/ecommerce/brand-marquee';
import { FlashDeals } from '@/components/ecommerce/flash-deals';
import { FaqAccordion } from '@/components/legal/faq-accordion';
import { getFeaturedProducts, getNewArrivals, getBestSellers, getHomeStats, getFeaturedTestimonials } from '@/services/product.service';
import { getCategories } from '@/services/category.service';
import { zkrDepartments, matchDepartmentForCategory } from '@/lib/zkr-departments';

const homeFaqs = [
  {
    question: 'How long does shipping take?',
    answer: 'Standard shipping typically takes 3–5 business days. Express options are available at checkout.',
  },
  {
    question: 'What is your return policy?',
    answer: 'Most items can be returned within 30 days of delivery for a full refund, unused and in original packaging.',
  },
  {
    question: 'Is my payment information secure?',
    answer: 'Card payments, when enabled, are processed through Stripe, a PCI-compliant payment processor. If card payments are unavailable, checkout offers a clearly labeled demo order with no payment. We never store your card details.',
  },
  {
    question: 'Do I need an account to order?',
    answer: 'Yes, a free account keeps your order history, wishlist, and returns organized in one place.',
  },
];

export const metadata: Metadata = {
  title: "ZKR Store — Curated Everyday Objects",
  description:
    "Shop curated electronics, workspace tools, and everyday essentials with fast shipping and secure checkout.",
  openGraph: {
    title: "ZKR Store — Curated Everyday Objects",
    description:
      "Shop curated electronics, workspace tools, and everyday essentials with fast shipping and secure checkout.",
    images: ["/og-image.jpg"],
  },
  twitter: {
    card: "summary_large_image",
    title: "ZKR Store — Curated Everyday Objects",
    description:
      "Shop curated electronics, workspace tools, and everyday essentials with fast shipping and secure checkout.",
    images: ["/og-image.jpg"],
  },
};

export default async function HomePage() {
  const [featured, newArrivals, bestSellers, homeStats, testimonials, liveCategories] = await Promise.all([
    getFeaturedProducts(),
    getNewArrivals(),
    getBestSellers(),
    getHomeStats(),
    getFeaturedTestimonials(),
    getCategories(),
  ]);

  const showcaseProducts = featured as any[];
  const trendingProducts = (bestSellers as any[]).slice(0, 8);

  const allCandidates = [...(featured as any[]), ...(newArrivals as any[]), ...(bestSellers as any[])];
  const flashDealsProducts = allCandidates
    .filter((p, i, arr) => arr.findIndex((x) => x.id === p.id) === i)
    .filter((p) => p.compareAtPrice && Number(p.compareAtPrice) > Number(p.price))
    .slice(0, 4);

  return (
    <div className="flex flex-col">
      {/* Asymmetric Editorial Hero */}
      <section className="border-b border-border bg-background">
        <div className="container mx-auto px-4 py-12 md:py-20">
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-10 lg:gap-12 items-center">
            <div className="lg:col-span-5 space-y-6">
              <p className="text-sm font-medium text-primary">
                2026 Collection
              </p>

              <h1 className="font-editorial text-5xl sm:text-6xl lg:text-[4.25rem] leading-[1.02] text-foreground">
                Thoughtful goods for modern living
              </h1>

              <p className="text-base md:text-lg text-muted-foreground max-w-md text-pretty">
                Curated electronics, workspace essentials, and everyday objects—transparently priced and shipped with care.
              </p>

              <div className="flex flex-wrap items-center gap-4 pt-1">
                <Button size="lg" asChild>
                  <Link href="/products">Shop catalog</Link>
                </Button>
                <Link
                  href="/categories"
                  className="text-sm font-medium text-foreground underline underline-offset-4 decoration-border hover:decoration-foreground transition-colors px-2 py-2"
                >
                  Browse categories
                </Link>
              </div>

              {(homeStats.customerCount > 0 || homeStats.ratingCount > 0) && (
                <div className="pt-6 border-t border-border flex flex-wrap items-center gap-6 text-sm text-muted-foreground tabular-price">
                  {homeStats.customerCount > 0 && (
                    <div>
                      <span className="font-semibold text-foreground">
                        {homeStats.customerCount.toLocaleString()}
                      </span>{' '}
                      registered customers
                    </div>
                  )}
                  {homeStats.ratingCount > 0 && (
                    <div className="flex items-center gap-1.5">
                      <Star className="w-4 h-4 fill-warm text-warm" />
                      <span className="font-semibold text-foreground">
                        {homeStats.averageRating.toFixed(1)}
                      </span>
                      <span>({homeStats.ratingCount.toLocaleString()} reviews)</span>
                    </div>
                  )}
                </div>
              )}
            </div>

            <div className="lg:col-span-7">
              {showcaseProducts.length > 0 ? (
                <HeroShowcase products={showcaseProducts} />
              ) : (
                <div className="relative aspect-[16/10] rounded-2xl overflow-hidden border border-border bg-secondary">
                  <Image
                    src="/products/macbook.jpg"
                    alt="Curated workspace essentials"
                    fill
                    priority
                    sizes="(max-width: 1024px) 100vw, 58vw"
                    className="object-cover"
                  />
                </div>
              )}
            </div>
          </div>
        </div>
      </section>

      <BrandMarquee />

      {/* Store Standards Strip */}
      <section className="border-b border-border bg-card">
        <div className="container mx-auto px-4">
          <div className="grid grid-cols-2 lg:grid-cols-4 divide-y lg:divide-y-0 lg:divide-x divide-border">
            {[
              { icon: Truck, title: 'Free shipping', desc: 'On orders over $100' },
              { icon: Shield, title: 'Encrypted checkout', desc: 'Secure payment step' },
              { icon: RefreshCw, title: '30-day returns', desc: 'Unused, original packaging' },
              { icon: Headphones, title: 'Direct support', desc: 'Real order assistance' },
            ].map((feature) => (
              <div
                key={feature.title}
                className="flex items-start gap-3.5 py-6 px-4 lg:px-6"
              >
                <feature.icon className="w-5 h-5 text-primary shrink-0 mt-0.5" />
                <div>
                  <h2 className="text-sm font-semibold text-foreground">{feature.title}</h2>
                  <p className="text-xs text-muted-foreground mt-0.5">{feature.desc}</p>
                </div>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* Department Discovery */}
      <section className="py-16 md:py-20 border-b border-border">
        <div className="container mx-auto px-4">
          <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4 mb-8">
            <div>
              <h2 className="font-editorial text-3xl md:text-4xl text-foreground">
                Shop by department
              </h2>
              <p className="text-sm text-muted-foreground mt-1">
                Focused collections across technology, audio, home, and daily carry
              </p>
            </div>
            <Link
              href="/categories"
              className="text-sm font-medium text-primary hover:underline underline-offset-4"
            >
              All departments
            </Link>
          </div>

          <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 md:gap-6">
            {zkrDepartments.slice(0, 4).map((dept) => {
              const matchedCat = (liveCategories as any[]).find(
                (c) => matchDepartmentForCategory(c.slug)?.id === dept.id
              );
              const href = matchedCat ? `/products?category=${matchedCat.slug}` : '/categories';

              return (
                <Link
                  key={dept.id}
                  href={href}
                  className="group rounded-xl border border-border bg-card overflow-hidden transition-colors duration-200 hover:border-foreground/25 hover:shadow-premium"
                >
                  <div className="relative aspect-[4/3] bg-secondary overflow-hidden">
                    <Image
                      src={matchedCat?.image || dept.image}
                      alt={matchedCat?.name || dept.name}
                      fill
                      sizes="(max-width: 1024px) 50vw, 25vw"
                      className="object-cover group-hover:scale-[1.03] transition-transform duration-300"
                    />
                  </div>
                  <div className="p-4">
                    <div className="flex items-baseline justify-between gap-2">
                      <h3 className="font-semibold text-sm text-foreground group-hover:text-primary transition-colors">
                        {matchedCat ? matchedCat.name : dept.name}
                      </h3>
                      {matchedCat && (
                        <span className="text-xs text-muted-foreground tabular-price">
                          {matchedCat._count?.products ?? 0}
                        </span>
                      )}
                    </div>
                    <p className="text-xs text-muted-foreground mt-1 line-clamp-1">
                      {dept.subtitle}
                    </p>
                  </div>
                </Link>
              );
            })}
          </div>
        </div>
      </section>

      {/* Featured Products */}
      {featured.length > 0 && (
        <section className="py-16 md:py-20">
          <div className="container mx-auto px-4">
            <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4 mb-8">
              <div>
                <h2 className="font-editorial text-3xl md:text-4xl text-foreground">
                  Featured selection
                </h2>
                <p className="text-sm text-muted-foreground mt-1">
                  Standout pieces from the current catalog
                </p>
              </div>
              <Link
                href="/products?featured=true"
                className="text-sm font-medium text-primary hover:underline underline-offset-4"
              >
                View all featured
              </Link>
            </div>
            <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-4 md:gap-6">
              {featured.map((product: any) => (
                <ProductCard key={product.id} product={product} />
              ))}
            </div>
          </div>
        </section>
      )}

      {/* Conditional Markdowns Callout (only shown if genuine discounted products exist) */}
      {flashDealsProducts.length > 0 && (
        <FlashDeals products={flashDealsProducts} />
      )}

      {/* New Arrivals */}
      {newArrivals.length > 0 && (
        <section className="py-16 md:py-20 bg-secondary/40 border-y border-border">
          <div className="container mx-auto px-4">
            <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4 mb-8">
              <div>
                <h2 className="font-editorial text-3xl md:text-4xl text-foreground">
                  New arrivals
                </h2>
                <p className="text-sm text-muted-foreground mt-1">
                  Recent additions across electronics, apparel, and home
                </p>
              </div>
              <Link
                href="/products?new=true"
                className="text-sm font-medium text-primary hover:underline underline-offset-4"
              >
                View all new arrivals
              </Link>
            </div>
            <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-4 md:gap-6">
              {newArrivals.map((product: any) => (
                <ProductCard key={product.id} product={product} />
              ))}
            </div>
          </div>
        </section>
      )}

      {/* Best Sellers */}
      {trendingProducts.length > 0 && (
        <section className="py-16 md:py-20">
          <div className="container mx-auto px-4">
            <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4 mb-8">
              <div>
                <h2 className="font-editorial text-3xl md:text-4xl text-foreground">
                  Popular right now
                </h2>
                <p className="text-sm text-muted-foreground mt-1">
                  Most ordered items from the catalog
                </p>
              </div>
              <Link
                href="/products?sort=popular"
                className="text-sm font-medium text-primary hover:underline underline-offset-4"
              >
                Explore best sellers
              </Link>
            </div>
            <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-4 md:gap-6">
              {trendingProducts.map((product: any) => (
                <ProductCard key={product.id} product={product} />
              ))}
            </div>
          </div>
        </section>
      )}

      {/* Verified Customer Reviews */}
      {testimonials.length > 0 && (
        <section className="py-16 md:py-20 border-y border-border bg-card">
          <div className="container mx-auto px-4">
            <div className="max-w-xl mb-10">
              <h2 className="font-editorial text-3xl md:text-4xl text-foreground">
                Customer notes
              </h2>
              <p className="text-sm text-muted-foreground mt-1">
                Reviews submitted by ZKR shoppers
              </p>
            </div>
            <div className="grid md:grid-cols-3 gap-6">
              {(testimonials as any[]).map((review) => (
                <Card key={review.id} className="bg-background">
                  <CardContent className="pt-6 space-y-4">
                    <div className="flex gap-1" role="img" aria-label={`${review.rating} out of 5 stars`}>
                      {Array.from({ length: review.rating }).map((_, i) => (
                        <Star key={i} className="w-4 h-4 fill-warm text-warm" />
                      ))}
                    </div>
                    <p className="text-sm text-foreground/90 leading-relaxed">
                      &ldquo;{review.content}&rdquo;
                    </p>
                    <div className="pt-2 border-t border-border">
                      <p className="text-sm font-medium text-foreground">
                        {review.user?.name || 'ZKR Customer'}
                      </p>
                      <p className="text-xs text-muted-foreground">
                        {review.isVerified ? 'Verified buyer' : 'Customer'} — {review.product.name}
                      </p>
                    </div>
                  </CardContent>
                </Card>
              ))}
            </div>
          </div>
        </section>
      )}

      {/* FAQ */}
      <section className="py-16 md:py-20">
        <div className="container mx-auto px-4 max-w-3xl">
          <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4 mb-8">
            <div>
              <h2 className="font-editorial text-3xl text-foreground">
                Frequently asked questions
              </h2>
              <p className="text-sm text-muted-foreground mt-1">
                Shipping, returns, and checkout details
              </p>
            </div>
            <Link href="/faq" className="text-sm font-medium text-primary hover:underline underline-offset-4">
              View all FAQs
            </Link>
          </div>
          <FaqAccordion items={homeFaqs} />
        </div>
      </section>

      {/* Closing CTA */}
      <section className="py-16 md:py-20 border-t border-border bg-secondary/50">
        <div className="container mx-auto px-4">
          <div className="max-w-2xl space-y-5">
            <h2 className="font-editorial text-3xl md:text-4xl text-foreground">
              Browse the full catalog or create an account to save favorites
            </h2>
            <div className="flex flex-wrap gap-3 pt-1">
              <Button size="lg" asChild>
                <Link href="/products">Browse products</Link>
              </Button>
              <Button size="lg" variant="outline" asChild>
                <Link href="/register">Create account</Link>
              </Button>
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
