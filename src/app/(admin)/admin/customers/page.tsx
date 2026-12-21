import Link from 'next/link';
import { redirect } from 'next/navigation';
import { Users, Search, ChevronRight } from 'lucide-react';

import { adminListCustomers } from '@/services/admin-user.service';
import { getAuthenticatedUser } from '@/lib/authz';
import { hasPermission } from '@/lib/permissions';
import { formatPrice } from '@/lib/utils';
import { Card, CardContent } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Pagination } from '@/components/ui/pagination';

export const metadata = {
  title: 'Customers — Admin — ZKR E-Commerce',
};

export default async function AdminCustomersPage({
  searchParams,
}: {
  searchParams: Promise<{ q?: string; page?: string }>;
}) {
  const { q, page: pageParam } = await searchParams;
  const user = await getAuthenticatedUser();

  if (!user || !hasPermission(user.role, 'customers:read')) {
    redirect('/admin');
  }

  const page = Number(pageParam) || 1;
  const { customers, total, pages } = await adminListCustomers({ search: q, page });

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-3xl font-bold">Customers</h1>
        <p className="text-muted-foreground">{total} total customers</p>
      </div>

      <form className="relative max-w-sm">
        <button type="submit" className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" aria-label="Search">
          <Search className="w-4 h-4" />
        </button>
        <input
          type="text"
          name="q"
          aria-label="Search customers by name or email"
          defaultValue={q}
          placeholder="Search by name or email..."
          className="w-full h-10 pl-10 pr-3 rounded-xl border border-input bg-background text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        />
      </form>

      {customers.length === 0 ? (
        <Card>
          <CardContent className="py-16 text-center">
            <Users className="w-8 h-8 text-muted-foreground mx-auto mb-3" />
            <p className="text-muted-foreground">No customers found.</p>
          </CardContent>
        </Card>
      ) : (
        <Card>
          <CardContent className="p-0 divide-y divide-border">
            {(customers as any[]).map((customer) => (
              <Link
                key={customer.id}
                href={`/admin/customers/${customer.id}`}
                className="flex items-center gap-4 px-5 py-4 hover:bg-muted/50 transition-colors"
              >
                <div className="h-10 w-10 rounded-full bg-muted flex items-center justify-center shrink-0 text-sm font-medium text-muted-foreground">
                  {(customer.name || customer.email || '?').charAt(0).toUpperCase()}
                </div>

                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <p className="font-medium text-foreground">{customer.name || 'Unnamed'}</p>
                    {customer.status !== 'active' && (
                      <Badge variant="outline" size="sm">{customer.status}</Badge>
                    )}
                  </div>
                  <p className="text-sm text-muted-foreground mt-0.5 truncate">
                    {customer.email} · {customer._count.orders}{' '}
                    {customer._count.orders === 1 ? 'order' : 'orders'} · Joined{' '}
                    {new Date(customer.createdAt).toLocaleDateString()}
                  </p>
                </div>

                <p className="font-semibold text-foreground shrink-0">
                  {formatPrice(customer.totalSpent)}
                </p>

                <ChevronRight className="w-4 h-4 text-muted-foreground shrink-0" />
              </Link>
            ))}
          </CardContent>
        </Card>
      )}

      {pages > 1 && (
        <Pagination currentPage={page} totalPages={pages} baseUrl="/admin/customers" />
      )}
    </div>
  );
}
