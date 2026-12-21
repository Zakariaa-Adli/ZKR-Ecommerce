import Link from 'next/link';
import { Package, Search, ChevronRight } from 'lucide-react';

import { adminListOrders } from '@/services/admin-order.service';
import { formatPrice } from '@/lib/utils';
import { Card, CardContent } from '@/components/ui/card';
import { Pagination } from '@/components/ui/pagination';
import { OrderStatusBadge } from '@/components/ecommerce/order-status-badge';
import { PaymentStatusBadge } from '@/components/ecommerce/payment-status-badge';

export const metadata = {
  title: 'Orders — Admin — ZKR E-Commerce',
};

const STATUS_OPTIONS = [
  'PENDING',
  'CONFIRMED',
  'PROCESSING',
  'SHIPPED',
  'DELIVERED',
  'CANCELLED',
  'REFUNDED',
  'FAILED',
];

export default async function AdminOrdersPage({
  searchParams,
}: {
  searchParams: Promise<{ q?: string; status?: string; page?: string }>;
}) {
  const { q, status: statusFilter, page: pageParam } = await searchParams;
  const page = Number(pageParam) || 1;
  const { orders, total, pages } = await adminListOrders({
    search: q,
    status: statusFilter,
    page,
  });

  const query = q?.trim();
  const filterHref = (status?: string) => {
    const params = new URLSearchParams();
    if (query) params.set('q', query);
    if (status) params.set('status', status);
    const qs = params.toString();
    return qs ? `/admin/orders?${qs}` : '/admin/orders';
  };

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-3xl font-bold">Orders</h1>
        <p className="text-muted-foreground">{total} total orders</p>
      </div>

      <div className="flex flex-col sm:flex-row sm:flex-wrap sm:items-start gap-3">
        <form className="relative w-full sm:w-72 lg:w-80 shrink-0">
          <button type="submit" className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" aria-label="Search">
            <Search className="w-4 h-4" />
          </button>
          {statusFilter && <input type="hidden" name="status" value={statusFilter} />}
          <input
            type="text"
            name="q"
            aria-label="Search orders by order number or customer"
            defaultValue={q}
            placeholder="Search by order # or customer..."
            className="w-full h-10 pl-10 pr-3 rounded-xl border border-input bg-background text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          />
        </form>

        <div className="flex flex-wrap gap-2 sm:min-w-0 sm:flex-1">
          <Link
            href={filterHref()}
            className={`text-xs font-medium px-3 py-1.5 rounded-full border transition-colors ${
              !statusFilter
                ? 'bg-primary text-primary-foreground border-primary'
                : 'border-input text-muted-foreground hover:text-foreground'
            }`}
          >
            All
          </Link>
          {STATUS_OPTIONS.map((status) => (
            <Link
              key={status}
              href={filterHref(status)}
              className={`text-xs font-medium px-3 py-1.5 rounded-full border transition-colors ${
                statusFilter === status
                  ? 'bg-primary text-primary-foreground border-primary'
                  : 'border-input text-muted-foreground hover:text-foreground'
              }`}
            >
              {status.charAt(0) + status.slice(1).toLowerCase()}
            </Link>
          ))}
        </div>
      </div>

      {orders.length === 0 ? (
        <Card>
          <CardContent className="py-16 text-center">
            <Package className="w-8 h-8 text-muted-foreground mx-auto mb-3" />
            <p className="text-muted-foreground">No orders found.</p>
          </CardContent>
        </Card>
      ) : (
        <Card>
          <CardContent className="p-0 divide-y divide-border">
            {(orders as any[]).map((order) => (
              <Link
                key={order.id}
                href={`/admin/orders/${order.orderNumber}`}
                className="flex items-center gap-4 px-5 py-4 hover:bg-muted/50 transition-colors"
              >
                <div className="h-10 w-10 rounded-full bg-muted flex items-center justify-center shrink-0">
                  <Package className="w-4 h-4 text-muted-foreground" />
                </div>

                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <p className="font-medium text-foreground">#{order.orderNumber}</p>
                    <OrderStatusBadge status={order.status} />
                    <PaymentStatusBadge status={order.paymentStatus} />
                    {order.needsReview && (
                      <span className="text-xs font-medium text-accent">
                        Needs review
                      </span>
                    )}
                  </div>
                  <p className="text-sm text-muted-foreground mt-0.5 truncate">
                    {order.user?.name || order.user?.email} · {order._count.items} items ·{' '}
                    {new Date(order.createdAt).toLocaleDateString()}
                  </p>
                </div>

                <p className="font-semibold text-foreground shrink-0">
                  {formatPrice(Number(order.total))}
                </p>

                <ChevronRight className="w-4 h-4 text-muted-foreground shrink-0" />
              </Link>
            ))}
          </CardContent>
        </Card>
      )}

      {pages > 1 && (
        <Pagination currentPage={page} totalPages={pages} baseUrl="/admin/orders" />
      )}
    </div>
  );
}
