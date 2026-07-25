import Link from 'next/link';
import { CheckCircle2, PackageSearch } from 'lucide-react';

import { retrieveCheckoutSession } from '@/lib/stripe';
import { Button } from '@/components/ui/button';

export default async function CheckoutSuccessPage({
  searchParams,
}: {
  searchParams: { session_id?: string };
}) {
  const sessionId = searchParams.session_id;

  let orderNumber: string | null = null;

  if (sessionId) {
    try {
      const session = await retrieveCheckoutSession(sessionId);
      orderNumber = (session.metadata?.orderId as string) || null;
    } catch (error) {
      console.error('checkout success lookup error:', error);
    }
  }

  return (
    <div className="relative min-h-[70vh] flex items-center justify-center px-4 overflow-hidden">
      <div className="absolute top-1/3 left-1/2 -translate-x-1/2 h-[300px] w-[400px] rounded-full bg-primary/[0.06] blur-[100px] pointer-events-none" />

      <div className="relative text-center max-w-md">
        <div className="mx-auto w-16 h-16 rounded-2xl bg-primary/10 border border-primary/20 flex items-center justify-center mb-5">
          <CheckCircle2 className="w-8 h-8 text-primary" />
        </div>

        <h1 className="text-2xl font-bold text-foreground">Order confirmed</h1>
        <p className="text-muted-foreground mt-2">
          {orderNumber ? (
            <>
              Thank you — your order{' '}
              <span className="text-foreground font-medium">#{orderNumber}</span> has been
              placed. We&apos;ll email you a confirmation shortly.
            </>
          ) : (
            'Thank you — your payment was received. We\u2019ll email you a confirmation shortly.'
          )}
        </p>

        <div className="flex flex-col sm:flex-row gap-3 justify-center mt-6">
          {orderNumber ? (
            <Button size="lg" asChild>
              <Link href={`/account/orders/${orderNumber}`}>
                <PackageSearch className="w-4 h-4" />
                View order
              </Link>
            </Button>
          ) : (
            <Button size="lg" asChild>
              <Link href="/account/orders">
                <PackageSearch className="w-4 h-4" />
                View my orders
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
