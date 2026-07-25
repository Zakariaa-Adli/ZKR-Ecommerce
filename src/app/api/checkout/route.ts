import { NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import { createOrderFromItems, createPaymentIntent } from '@/services/order.service';
import { AppError } from '@/lib/auth-errors';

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
    const { url } = await createPaymentIntent(order.id);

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
