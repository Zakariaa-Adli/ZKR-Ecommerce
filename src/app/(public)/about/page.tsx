import { Shield, Truck, Award, Leaf } from 'lucide-react';
import prisma from '@/lib/prisma';

const values = [
  { icon: Shield, title: 'Uncompromising Quality', description: 'Every product is checked against our listing standards before it goes live.' },
  { icon: Truck, title: 'Fast & Reliable Shipping', description: 'Orders ship with tracked delivery, and the status is visible in your account.' },
  { icon: Award, title: 'Customer First', description: 'Questions about an order go to a real support inbox, not a dead form.' },
  { icon: Leaf, title: 'Sustainable Practices', description: 'We favour recyclable packaging and consolidated shipments.' },
];

export const metadata = {
  title: 'About Us — ZKR',
  description: 'Learn about ZKR, our mission, and how we run the store.',
};

export default async function AboutPage() {
  // Store figures come from the live catalog. No invented customer counts.
  const [productCount, categoryCount, deliveredCount, ratingAgg] =
    await Promise.all([
      prisma.product.count({ where: { isActive: true, deletedAt: null } }),
      prisma.category.count({ where: { isActive: true } }),
      prisma.order.count({ where: { status: 'DELIVERED' } }),
      prisma.rating.aggregate({ _avg: { value: true }, _count: { value: true } }),
    ]);

  const ratingCount = ratingAgg._count.value || 0;
  const stats = [
    { label: 'Products in Catalog', value: productCount.toLocaleString() },
    { label: 'Categories', value: categoryCount.toLocaleString() },
    { label: 'Orders Delivered', value: deliveredCount.toLocaleString() },
    {
      label: 'Customer Rating',
      value: ratingCount > 0 ? `${(ratingAgg._avg.value || 0).toFixed(1)}★` : 'New store',
    },
  ];

  return (
    <div className="container mx-auto px-4 py-12 md:py-16">
      <div className="max-w-2xl mb-12">
        <p className="text-sm font-medium text-primary mb-2">About ZKR Store</p>
        <h1 className="font-editorial text-4xl md:text-5xl text-foreground mb-4">
          A curated catalog built around clarity and trust
        </h1>
        <p className="text-base md:text-lg text-muted-foreground leading-relaxed">
          ZKR is built around a straightforward principle: accurate product
          specifications, transparent pricing, and a checkout flow you can verify.
          Every store figure below reflects the live catalog.
        </p>
      </div>

      <div className="grid grid-cols-2 md:grid-cols-4 border border-border rounded-xl bg-card divide-y md:divide-y-0 md:divide-x divide-border mb-16">
        {stats.map((stat) => (
          <div key={stat.label} className="p-6">
            <div className="text-2xl md:text-3xl font-semibold text-foreground tabular-price mb-1">
              {stat.value}
            </div>
            <div className="text-xs text-muted-foreground">{stat.label}</div>
          </div>
        ))}
      </div>

      <div className="mb-12">
        <h2 className="font-editorial text-3xl text-foreground mb-8">Store standards</h2>
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-6">
          {values.map((value) => (
            <div key={value.title} className="p-6 rounded-xl border border-border bg-card">
              <div className="w-10 h-10 rounded-lg bg-secondary border border-border text-primary flex items-center justify-center mb-4">
                <value.icon className="w-5 h-5" />
              </div>
              <h3 className="text-base font-semibold text-foreground mb-1.5">{value.title}</h3>
              <p className="text-sm text-muted-foreground leading-relaxed">{value.description}</p>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
