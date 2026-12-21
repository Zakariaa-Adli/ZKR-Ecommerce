import Link from 'next/link';
import Image from 'next/image';
import { notFound } from 'next/navigation';
import { ArrowLeft, ArrowRightLeft, CreditCard, Mail, MapPin, Package, RotateCcw } from 'lucide-react';

import { adminGetOrder } from '@/services/admin-order.service';
import { formatPrice } from '@/lib/utils';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { OrderStatusControl } from '@/components/admin/order-status-control';
import { OrderStatusBadge } from '@/components/ecommerce/order-status-badge';
import { PaymentStatusBadge } from '@/components/ecommerce/payment-status-badge';
import { RefundControl } from '@/components/admin/refund-control';
import { getAuthenticatedUser } from '@/lib/authz';
import { hasPermission } from '@/lib/permissions';

export const metadata = {
  title: 'Order Details — Admin — ZKR E-Commerce',
};

export default async function AdminOrderDetailPage({
  params,
}: {
  params: Promise<{ orderNumber: string }>;
}) {
  const { orderNumber } = await params;
  const [user, order] = await Promise.all([
    getAuthenticatedUser(),
    adminGetOrder(orderNumber).catch(() => null),
  ]);

  if (!order) notFound();

  const canUpdate = hasPermission(user?.role, 'orders:write');
  const canRefund = hasPermission(user?.role, 'refunds:write');

  const shippingAddress = order.shippingAddress as Record<string, any> | null;

  return (
    <div className="space-y-6">
      <Link
        href="/admin/orders"
        className="inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground transition-colors"
      >
        <ArrowLeft className="w-3.5 h-3.5" />
        Back to orders
      </Link>

      <div className="flex items-center justify-between flex-wrap gap-3">
        <div>
          <h1 className="text-2xl font-bold">Order #{order.orderNumber}</h1>
          <p className="text-sm text-muted-foreground mt-1">
            Placed{' '}
            {new Date(order.createdAt).toLocaleDateString(undefined, {
              year: 'numeric', month: 'long', day: 'numeric',
            })}
          </p>
          <div className="flex items-center gap-2 flex-wrap mt-2">
            <OrderStatusBadge status={order.status} />
            <PaymentStatusBadge status={order.paymentStatus} />
            {order.needsReview && (
              <span className="text-xs font-medium text-accent">
                Needs review
              </span>
            )}
          </div>
        </div>
        {canUpdate && (
          <OrderStatusControl
            orderNumber={order.orderNumber}
            status={order.status}
            paymentStatus={order.paymentStatus}
            paymentMethod={order.paymentMethod}
          />
        )}
      </div>

      {order.needsReview && (
        <div className="rounded-xl border border-accent/40 bg-accent/5 p-4 text-sm">
          <p className="font-medium">Payment verification requires review</p>
          {order.needsReviewReason && (
            <p className="text-muted-foreground mt-1">
              {order.needsReviewReason}
            </p>
          )}
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <div className="lg:col-span-2 space-y-4">
          <Card>
            <CardHeader>
              <CardTitle className="text-lg flex items-center gap-2">
                <Package className="w-4 h-4 text-primary" /> Items
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              {(order.items as any[]).map((item) => (
                <div key={item.id} className="flex items-center gap-4">
                  <div className="relative h-14 w-14 rounded-xl overflow-hidden bg-muted shrink-0">
                    {item.product?.images?.[0]?.url && (
                      <Image src={item.product.images[0].url} alt={item.name} fill className="object-cover" />
                    )}
                  </div>
                  <div className="flex-1 min-w-0">
                    <p className="font-medium text-foreground line-clamp-1">{item.name}</p>
                    <p className="text-sm text-muted-foreground">Qty {item.quantity}</p>
                  </div>
                  <p className="font-semibold text-foreground shrink-0">
                    {formatPrice(Number(item.price) * item.quantity)}
                  </p>
                </div>
              ))}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-lg flex items-center gap-2">
                <Mail className="w-4 h-4 text-primary" /> Customer
              </CardTitle>
            </CardHeader>
            <CardContent className="text-sm text-muted-foreground">
              <p className="text-foreground font-medium">{order.user?.name || 'Guest'}</p>
              <p>{order.user?.email}</p>
            </CardContent>
          </Card>

          {shippingAddress && (
            <Card>
              <CardHeader>
                <CardTitle className="text-lg flex items-center gap-2">
                  <MapPin className="w-4 h-4 text-primary" /> Shipping Address
                </CardTitle>
              </CardHeader>
              <CardContent className="text-sm text-muted-foreground space-y-0.5">
                {shippingAddress.fullName && <p className="text-foreground font-medium">{shippingAddress.fullName}</p>}
                {shippingAddress.address && <p>{shippingAddress.address}</p>}
                {(shippingAddress.city || shippingAddress.postalCode) && (
                  <p>{[shippingAddress.city, shippingAddress.postalCode].filter(Boolean).join(', ')}</p>
                )}
              </CardContent>
            </Card>
          )}

          {canRefund && (
            <Card>
              <CardHeader>
                <CardTitle className="text-lg flex items-center gap-2">
                  <RotateCcw className="w-4 h-4 text-primary" /> Refund Payment
                </CardTitle>
              </CardHeader>
              <CardContent>
                <RefundControl
                  orderNumber={order.orderNumber}
                  paymentStatus={order.paymentStatus}
                />
              </CardContent>
            </Card>
          )}

          {(order.refunds?.length ?? 0) > 0 && (
            <Card>
              <CardHeader>
                <CardTitle className="text-lg flex items-center gap-2">
                  <RotateCcw className="w-4 h-4 text-primary" /> Refunds
                </CardTitle>
              </CardHeader>
              <CardContent className="space-y-3 text-sm">
                {order.refunds.map((refund: any) => (
                  <div key={refund.id} className="rounded-lg border border-border/60 p-3">
                    <div className="flex items-center justify-between gap-3">
                      <span className="font-medium">
                        {formatPrice(refund.amountMinor / 100)} {refund.currency}
                      </span>
                      <span className="text-xs text-muted-foreground">
                        {refund.status}
                      </span>
                    </div>
                    {refund.reason && (
                      <p className="text-xs text-muted-foreground mt-1">
                        {refund.reason}
                      </p>
                    )}
                    <p className="text-xs text-muted-foreground mt-1">
                      Created {new Date(refund.createdAt).toLocaleString()}
                      {refund.stripeRefundId ? ` · ${refund.stripeRefundId}` : ''}
                    </p>
                  </div>
                ))}
              </CardContent>
            </Card>
          )}

          {(order.paymentAttempts?.length ?? 0) > 0 && (
            <Card>
              <CardHeader>
                <CardTitle className="text-lg flex items-center gap-2">
                  <CreditCard className="w-4 h-4 text-primary" /> Payment Attempts
                </CardTitle>
              </CardHeader>
              <CardContent className="space-y-3 text-sm">
                {order.paymentAttempts.map((attempt: any) => (
                  <div key={attempt.id} className="rounded-lg border border-border/60 p-3">
                    <div className="flex items-center justify-between gap-3">
                      <span className="font-medium">{attempt.status}</span>
                      <span className="text-xs text-muted-foreground">
                        {formatPrice(attempt.amountMinor / 100)} {attempt.currency}
                      </span>
                    </div>
                    {attempt.needsReview && (
                      <p className="text-xs text-accent mt-1">
                        Review: {attempt.needsReviewReason || 'required'}
                      </p>
                    )}
                    {attempt.failureCode && (
                      <p className="text-xs text-muted-foreground mt-1">
                        Failure code: {attempt.failureCode}
                      </p>
                    )}
                    <p className="text-xs text-muted-foreground mt-1">
                      Updated {new Date(attempt.updatedAt).toLocaleString()}
                    </p>
                  </div>
                ))}
              </CardContent>
            </Card>
          )}

          {(order.transitions?.length ?? 0) > 0 && (
            <Card>
              <CardHeader>
                <CardTitle className="text-lg flex items-center gap-2">
                  <ArrowRightLeft className="w-4 h-4 text-primary" /> Recent Transitions
                </CardTitle>
              </CardHeader>
              <CardContent className="space-y-2 text-sm">
                {order.transitions.slice(0, 10).map((transition: any) => (
                  <div key={transition.id} className="rounded-lg border border-border/60 p-3">
                    <div className="flex items-center justify-between gap-3">
                      <span className="font-medium">
                        {transition.previousFulfillmentStatus ??
                          transition.previousPaymentStatus ??
                          '—'}{' '}
                        →{' '}
                        {transition.newFulfillmentStatus ??
                          transition.newPaymentStatus ??
                          '—'}
                      </span>
                      <span className="text-xs text-muted-foreground">
                        {transition.action || transition.source}
                      </span>
                    </div>
                    {transition.reason && (
                      <p className="text-xs text-muted-foreground mt-1">
                        {transition.reason}
                      </p>
                    )}
                    <p className="text-xs text-muted-foreground mt-1">
                      {new Date(transition.createdAt).toLocaleString()}
                      {transition.actorUser?.email
                        ? ` · ${transition.actorUser.email}`
                        : ''}
                    </p>
                  </div>
                ))}
              </CardContent>
            </Card>
          )}
        </div>

        <div className="lg:col-span-1">
          <Card className="sticky top-6">
            <CardHeader>
              <CardTitle className="text-lg">Order Summary</CardTitle>
            </CardHeader>
            <CardContent className="space-y-2.5 text-sm">
              <div className="flex justify-between text-muted-foreground">
                <span>Subtotal</span>
                <span className="text-foreground">{formatPrice(Number(order.subtotal))}</span>
              </div>
              <div className="flex justify-between text-muted-foreground">
                <span>Shipping</span>
                <span className="text-foreground">{formatPrice(Number(order.shipping))}</span>
              </div>
              <div className="flex justify-between text-muted-foreground">
                <span>Tax</span>
                <span className="text-foreground">{formatPrice(Number(order.tax))}</span>
              </div>
              <div className="flex justify-between text-muted-foreground">
                <span>Payment method</span>
                <span className="text-foreground">
                  {order.paymentMethod === 'demo'
                    ? 'Demo order (no charge)'
                    : order.paymentMethod === 'card'
                      ? 'Card (Stripe)'
                      : order.paymentMethod}
                </span>
              </div>
              <div className="border-t border-border pt-3 flex justify-between items-baseline">
                <span className="font-semibold text-foreground">Total</span>
                <span className="text-lg font-bold text-warm">{formatPrice(Number(order.total))}</span>
              </div>
              {Number(order.amountRefundedMinor || 0) > 0 && (
                <div className="flex justify-between text-muted-foreground">
                  <span>Refunded</span>
                  <span className="text-foreground">
                    {formatPrice(Number(order.amountRefundedMinor) / 100)}
                  </span>
                </div>
              )}
            </CardContent>
          </Card>
        </div>
      </div>
    </div>
  );
}
