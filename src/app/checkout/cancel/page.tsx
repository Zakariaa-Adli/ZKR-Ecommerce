import Link from 'next/link';
import { XCircle } from 'lucide-react';

import { Button } from '@/components/ui/button';

export default function CheckoutCancelPage() {
  return (
    <div className="relative min-h-[70vh] flex items-center justify-center px-4 overflow-hidden">
      <div className="absolute top-1/3 left-1/2 -translate-x-1/2 h-[300px] w-[400px] rounded-full bg-primary/[0.06] blur-[100px] pointer-events-none" />

      <div className="relative text-center max-w-md">
        <div className="mx-auto w-16 h-16 rounded-2xl bg-secondary border border-border flex items-center justify-center mb-5">
          <XCircle className="w-8 h-8 text-muted-foreground" />
        </div>

        <h1 className="text-2xl font-bold text-foreground">Checkout cancelled</h1>
        <p className="text-muted-foreground mt-2">
          You returned to the store before completing the hosted payment page.
          Your unpaid order is listed in your account, where you can cancel it
          to release reserved stock. If you completed a payment, wait for the
          payment confirmation.
        </p>

        <div className="flex flex-col sm:flex-row gap-3 justify-center mt-6">
          <Button size="lg" variant="outline" asChild>
            <Link href="/account/orders">View my orders</Link>
          </Button>
          <Button size="lg" asChild>
            <Link href="/products">Continue shopping</Link>
          </Button>
        </div>
      </div>
    </div>
  );
}
