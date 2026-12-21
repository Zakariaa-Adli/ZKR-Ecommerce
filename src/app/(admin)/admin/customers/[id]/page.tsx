import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { ArrowLeft, Mail, Calendar, Package, Star } from 'lucide-react';

import { adminGetCustomer } from '@/services/admin-user.service';
import { getAuthenticatedUser } from '@/lib/authz';
import { hasPermission } from '@/lib/permissions';
import { formatPrice } from '@/lib/utils';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { OrderStatusBadge } from '@/components/ecommerce/order-status-badge';

export const metadata = {
  title: 'Customer — Admin — ZKR E-Commerce',
};

export default async function AdminCustomerDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const user = await getAuthenticatedUser();

  if (!user || !hasPermission(user.role, 'customers:read')) {
    redirect('/admin');
  }

  const customer = await adminGetCustomer(id).catch(() => null);

  if (!customer) notFound();

  const c = customer as any;

  return (
    <div className="space-y-6">
      <Link
        href="/admin/customers"
        className="inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground transition-colors"
      >
        <ArrowLeft className="w-3.5 h-3.5" />
        Back to customers
      </Link>

      <div className="flex items-center gap-4">
        <div className="h-14 w-14 rounded-full bg-muted flex items-center justify-center text-lg font-medium text-muted-foreground shrink-0">
          {(c.name || c.email || '?').charAt(0).toUpperCase()}
        </div>
        <div>
          <h1 className="text-2xl font-bold">{c.name || 'Unnamed customer'}</h1>
          <p className="text-sm text-muted-foreground">{c.email}</p>
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <Card>
          <CardContent className="pt-6 flex items-center gap-3">
            <Package className="w-5 h-5 text-primary" />
            <div>
              <p className="text-xl font-bold">{c._count.orders}</p>
              <p className="text-xs text-muted-foreground">Orders</p>
            </div>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="pt-6 flex items-center gap-3">
            <Star className="w-5 h-5 text-primary" />
            <div>
              <p className="text-xl font-bold">{c._count.reviews}</p>
              <p className="text-xs text-muted-foreground">Reviews</p>
            </div>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="pt-6 flex items-center gap-3">
            <Calendar className="w-5 h-5 text-primary" />
            <div>
              <p className="text-sm font-bold">
                {new Date(c.createdAt).toLocaleDateString(undefined, {
                  year: 'numeric', month: 'short', day: 'numeric',
                })}
              </p>
              <p className="text-xs text-muted-foreground">Joined</p>
            </div>
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="text-lg flex items-center gap-2">
            <Mail className="w-4 h-4 text-primary" /> Recent Orders
          </CardTitle>
        </CardHeader>
        <CardContent className="p-0 divide-y divide-border">
          {c.orders.length === 0 ? (
            <p className="text-sm text-muted-foreground px-6 py-8 text-center">No orders yet.</p>
          ) : (
            c.orders.map((order: any) => (
              <Link
                key={order.id}
                href={`/admin/orders/${order.orderNumber}`}
                className="flex items-center gap-4 px-6 py-4 hover:bg-muted/50 transition-colors"
              >
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <p className="font-medium text-foreground">#{order.orderNumber}</p>
                    <OrderStatusBadge status={order.status} />
                  </div>
                  <p className="text-xs text-muted-foreground mt-0.5">
                    {new Date(order.createdAt).toLocaleDateString()}
                  </p>
                </div>
                <p className="font-semibold text-foreground shrink-0">
                  {formatPrice(Number(order.total))}
                </p>
              </Link>
            ))
          )}
        </CardContent>
      </Card>
    </div>
  );
}
