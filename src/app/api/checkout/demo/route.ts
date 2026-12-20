import { NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import { readBoundedTextBody } from '@/lib/request-limits';
import { normalizeShippingAddress } from '@/lib/checkout-address';
import {
  executeDemoCheckout,
  isDemoCheckoutAvailable,
} from '@/lib/demo-checkout-service';

/**
 * Clearly labeled demo order endpoint. Only available when Stripe card
 * payments are not properly configured (or when DEMO_CHECKOUT_ENABLED=true).
 * Orders created here are real database rows that stay unpaid (PENDING).
 */
export async function POST(req: Request) {
  try {
    if (!isDemoCheckoutAvailable()) {
      return NextResponse.json(
        {
          code: 'demo_checkout_unavailable',
          error: 'Demo checkout is not available on this deployment.',
        },
        { status: 403 }
      );
    }

    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return NextResponse.json(
        { error: 'You must be signed in to check out.' },
        { status: 401 }
      );
    }

    const bodyResult = await readBoundedTextBody(req, {
      maxBytes: 64 * 1024,
      requireJson: true,
    });
    if (!bodyResult.ok) {
      return NextResponse.json(
        { error: bodyResult.error },
        { status: bodyResult.status }
      );
    }

    let body: any;
    try {
      body = bodyResult.text ? JSON.parse(bodyResult.text) : null;
    } catch {
      return NextResponse.json(
        { error: 'Invalid checkout request.' },
        { status: 400 }
      );
    }

    const { items, shippingAddress } = body ?? {};
    if (!items || !Array.isArray(items) || items.length === 0) {
      return NextResponse.json({ error: 'Cart is empty' }, { status: 400 });
    }

    const normalizedShipping = normalizeShippingAddress(shippingAddress);
    if (!normalizedShipping) {
      return NextResponse.json(
        { error: 'A complete shipping address is required' },
        { status: 400 }
      );
    }

    const idempotencyKey = req.headers.get('idempotency-key') ?? '';
    const result = await executeDemoCheckout({
      userId: session.user.id,
      idempotencyKey,
      items: items.map((item: any) => ({
        productId: item?.productId,
        variantId: item?.variantId || undefined,
        quantity: item?.quantity,
      })),
      shippingAddress: normalizedShipping,
    });

    if (result.state === 'failed') {
      return NextResponse.json(
        { code: result.code, error: result.message },
        { status: result.statusCode }
      );
    }

    return NextResponse.json(
      {
        status: 'demo_placed',
        orderNumber: result.orderNumber,
        replayed: result.replayed,
        message:
          'Demo order placed. No payment was charged; the order is saved to your account.',
      },
      { status: 200 }
    );
  } catch (error: any) {
    console.error(
      'demo checkout route error:',
      typeof error?.name === 'string' ? error.name : 'UnknownError'
    );
    return NextResponse.json(
      { error: 'Could not place the demo order. Please try again.' },
      { status: 500 }
    );
  }
}
