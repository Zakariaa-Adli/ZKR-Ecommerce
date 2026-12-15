import { NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import { createOrderFromItems, createPaymentIntent } from '@/services/order.service';
import { AppError } from '@/lib/auth-errors';
import { isDefinitiveStripeCreationFailure } from '@/lib/order-policy';
import { releaseUnpaidOrder } from '@/lib/order-recovery';

export async function POST(req: Request) {
  try {
    // The /checkout page is already gated by middleware, but that only
    // protects page navigation. This endpoint can be hit directly, so it
    // needs its own server-side check — client-side gating alone isn't
    // trustworthy here.
    const session = await getServerSession(authOptions);

    if (!session?.user) {
      return NextResponse.json(
        { error: 'You must be signed in to check out.' },
        { status: 401 }
      );
    }

    const { items, shippingAddress } = await req.json();

    if (!items || items.length === 0) {
      return NextResponse.json(
        { error: 'Cart is empty' },
        { status: 400 }
      );
    }

    if (!shippingAddress?.address || !shippingAddress?.city || !shippingAddress?.postalCode) {
      return NextResponse.json(
        { error: 'A complete shipping address is required' },
        { status: 400 }
      );
    }

    // Creates a real order in the database — prices and stock are
    // re-validated from the database, never trusted from the client.
    const { order } = await createOrderFromItems({
      items: items.map((item: any) => ({
        productId: item.productId,
        variantId: item.variantId || undefined,
        quantity: item.quantity,
      })),
      shippingAddress,
      paymentMethod: 'card',
    });

    // Creates the Stripe Checkout session tied to that real order.
    let url: string | null = null;

    try {
      const payment = await createPaymentIntent(order.id);
      url = payment.url;
    } catch (paymentError) {
      console.error('checkout payment start error:', paymentError);

      // Only a definitive Stripe rejection (bad key, permission or invalid
      // request) proves no session was created. Release the reservation in
      // that case with the guarded transition. Network, timeout, rate-limit
      // and server errors are uncertain: keep the reservation so a session
      // that may exist is never released while it could still be paid.
      if (isDefinitiveStripeCreationFailure(paymentError)) {
        try {
          await releaseUnpaidOrder(order.orderNumber);
        } catch (releaseError) {
          console.error('checkout release error:', releaseError);
        }

        return NextResponse.json(
          { error: 'Could not start payment. Please try again.' },
          { status: 502 }
        );
      }

      return NextResponse.json(
        { error: 'Could not start payment. Please check your orders before trying again.' },
        { status: 502 }
      );
    }

    if (!url) {
      return NextResponse.json(
        { error: 'Could not start payment. Please check your orders before trying again.' },
        { status: 502 }
      );
    }

    return NextResponse.json({ url });
  } catch (error: any) {
    console.error('checkout error:', error);

    const status = error instanceof AppError ? error.statusCode : 500;

    return NextResponse.json(
      { error: error.message || 'Checkout failed' },
      { status }
    );
  }
}
