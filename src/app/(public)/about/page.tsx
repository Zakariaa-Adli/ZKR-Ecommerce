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
    <div className="container mx-auto px-4 py-16">
      <div className="max-w-3xl mx-auto text-center mb-16">
        <h1 className="text-4xl md:text-5xl font-bold tracking-tight mb-6">
          Redefining the Way You <span className="gradient-text">Shop Online</span>
        </h1>
        <p className="text-lg text-muted-foreground leading-relaxed">
          ZKR is built around a simple idea: a curated catalog, clear product
          information and a checkout you can trust. Everything shown here comes
          from the live store, not from a marketing template.
        </p>
      </div>

      <div className="grid grid-cols-2 md:grid-cols-4 gap-6 mb-20">
        {stats.map((stat) => (
          <div key={stat.label} className="text-center p-6 rounded-xl bg-muted/50 border border-border">
            <div className="text-3xl font-bold text-primary mb-1">{stat.value}</div>
            <div className="text-sm text-muted-foreground">{stat.label}</div>
          </div>
        ))}
      </div>

      <div className="mb-16">
        <h2 className="text-3xl font-bold text-center mb-12">Our Core Values</h2>
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-8">
          {values.map((value) => (
            <div key={value.title} className="p-6 rounded-xl border border-border bg-card hover:shadow-soft transition-shadow">
              <div className="w-12 h-12 rounded-lg bg-primary/10 text-primary flex items-center justify-center mb-4">
                <value.icon className="w-6 h-6" />
              </div>
              <h3 className="text-lg font-semibold mb-2">{value.title}</h3>
              <p className="text-sm text-muted-foreground">{value.description}</p>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
