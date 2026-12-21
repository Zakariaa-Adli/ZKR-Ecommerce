import Link from 'next/link';
import { getServerSession } from 'next-auth';
import { CheckCircle2, Clock, XCircle, PackageSearch } from 'lucide-react';

import { authOptions } from '@/lib/auth';
import prisma from '@/lib/prisma';
import { retrieveCheckoutSession } from '@/lib/stripe';
import { getCheckoutSuccessView } from '@/lib/order-policy';
import { expectedStripeLivemodeWithConfig } from '@/lib/payment-verification';
import { Button } from '@/components/ui/button';
import { SuccessAutoRefresh } from '@/components/checkout/success-auto-refresh';

/**
 * Checkout success page.
 *
 * The query string is never proof of payment. The order is resolved from
 * Stripe (when a key is configured) and then from the database, and only the
 * owner's order with paymentStatus = PAID is shown as confirmed. Without a
 * confirmed order the page shows a neutral pending state and never exposes
 * another customer's order number.
 */
export default async function CheckoutSuccessPage({
  searchParams,
}: {
  searchParams: Promise<{ session_id?: string; order?: string }>;
}) {
  const { session_id: sessionId, order: orderParam } = await searchParams;
  const session = await getServerSession(authOptions);
  const viewerId =
    (session?.user as { id?: string } | undefined)?.id ?? null;

  // Demo order confirmation: the query string is not proof either. The order
  // must belong to the signed-in viewer and must explicitly be a demo order
  // (paymentMethod = 'demo'). It is shown as a placed demo order, never paid.
  let demoOrder: {
    orderNumber: string;
    status: string;
    paymentStatus: string;
  } | null = null;
  if (!sessionId && viewerId && orderParam) {
    const foundDemo = await prisma.order.findUnique({
      where: { orderNumber: orderParam },
      select: {
        orderNumber: true,
        userId: true,
        paymentMethod: true,
        status: true,
        paymentStatus: true,
      },
    });
    if (
      foundDemo &&
      foundDemo.userId === viewerId &&
      foundDemo.paymentMethod === 'demo'
    ) {
      demoOrder = {
        orderNumber: foundDemo.orderNumber,
        status: foundDemo.status,
        paymentStatus: foundDemo.paymentStatus,
      };
    }
  }

  let order: {
    orderNumber: string;
    userId: string;
    paymentStatus: string;
    status: string;
  } | null = null;
  const modeConfig = expectedStripeLivemodeWithConfig();

  if (viewerId && sessionId && process.env.STRIPE_SECRET_KEY && modeConfig.ok) {
    try {
      const checkoutSession = await retrieveCheckoutSession(sessionId);
      const sessionLivemode = (checkoutSession as { livemode?: boolean }).livemode;
      const orderNumber = checkoutSession.metadata?.orderId;

      if (sessionLivemode === modeConfig.expectedLivemode && orderNumber) {
        const found = await prisma.order.findUnique({
          where: { orderNumber },
          select: {
            orderNumber: true,
            userId: true,
            paymentStatus: true,
            status: true,
          },
        });

        if (found && found.userId === viewerId) order = found;
      }
    } catch (error) {
      console.error(
        'checkout success lookup error:',
        error instanceof Error ? error.name : 'UnknownError'
      );
    }
  }

  const view = getCheckoutSuccessView(viewerId, order);
  const demoClosed = Boolean(
    demoOrder && ['CANCELLED', 'REFUNDED', 'FAILED'].includes(demoOrder.status)
  );
  const demoPlaced = Boolean(demoOrder && !demoClosed);
  const confirmed = view.state === 'confirmed' || demoPlaced;
  const notConfirmed = view.state === 'not_confirmed' || demoClosed;
  const displayOrderNumber = demoOrder?.orderNumber ?? view.orderNumber;

  const title = demoPlaced
    ? 'Demo order placed'
    : demoClosed
      ? 'Demo order closed'
      : confirmed
        ? order?.paymentStatus === 'PARTIALLY_REFUNDED'
          ? 'Order confirmed — partial refund processed'
          : 'Order confirmed'
        : notConfirmed
          ? 'Payment not confirmed'
          : 'Payment processing';

  return (
    <div className="relative min-h-[70vh] flex items-center justify-center px-4 overflow-hidden">
      <div className="absolute top-1/3 left-1/2 -translate-x-1/2 h-[300px] w-[400px] rounded-full bg-primary/[0.06] blur-[100px] pointer-events-none" />

      <div className="relative text-center max-w-md">
        {!confirmed && !notConfirmed && viewerId && <SuccessAutoRefresh />}
        <div className="mx-auto w-16 h-16 rounded-2xl bg-primary/10 border border-primary/20 flex items-center justify-center mb-5">
          {confirmed ? (
            <CheckCircle2 className="w-8 h-8 text-primary" />
          ) : notConfirmed ? (
            <XCircle className="w-8 h-8 text-muted-foreground" />
          ) : (
            <Clock className="w-8 h-8 text-muted-foreground" />
          )}
        </div>

        <h1 className="text-2xl font-bold text-foreground">{title}</h1>
        <p className="text-muted-foreground mt-2">
          {demoPlaced && demoOrder ? (
            <>
              Your demo order{' '}
              <span className="text-foreground font-medium">
                #{demoOrder.orderNumber}
              </span>{' '}
              was placed with no payment charged. Its payment status stays
              unpaid. You can track it from your account.
            </>
          ) : demoClosed && demoOrder ? (
            <>
              Demo order{' '}
              <span className="text-foreground font-medium">
                #{demoOrder.orderNumber}
              </span>{' '}
              is closed. No payment was charged.
            </>
          ) : confirmed && view.orderNumber ? (
            <>
              Thank you — your order{' '}
              <span className="text-foreground font-medium">
                #{view.orderNumber}
              </span>{' '}
              is confirmed and being prepared.
            </>
          ) : notConfirmed ? (
            <>
              No payment confirmation was found
              {view.orderNumber ? (
                <>
                  {' '}
                  for order{' '}
                  <span className="text-foreground font-medium">
                    #{view.orderNumber}
                  </span>
                </>
              ) : null}
              . If you were charged, contact support.
            </>
          ) : (
            <>
              Your payment is not confirmed yet. If you completed checkout,
              this page updates after the payment confirmation arrives.
              {viewerId
                ? ' Check your orders for the latest status.'
                : ' Sign in to see your order status.'}
            </>
          )}
        </p>

        <div className="flex flex-col sm:flex-row gap-3 justify-center mt-6">
          {confirmed && displayOrderNumber ? (
            <Button size="lg" asChild>
              <Link href={`/account/orders/${displayOrderNumber}`}>
                <PackageSearch className="w-4 h-4" />
                View order
              </Link>
            </Button>
          ) : viewerId ? (
            <Button size="lg" asChild>
              <Link href="/account/orders">
                <PackageSearch className="w-4 h-4" />
                View my orders
              </Link>
            </Button>
          ) : (
            <Button size="lg" asChild>
              <Link href="/login">
                <PackageSearch className="w-4 h-4" />
                Sign in
              </Link>
            </Button>
          )}
          <Button size="lg" variant="outline" asChild>
            <Link href="/products">Continue shopping</Link>
          </Button>
        </div>
      </div>
    </div>
  );
}
