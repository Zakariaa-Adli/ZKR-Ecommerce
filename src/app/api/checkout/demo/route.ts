import { NextResponse } from 'next/server';
import { readBoundedTextBody } from '@/lib/request-limits';
import { getAuthenticatedUser } from '@/lib/authz';
import { checkSharedRateLimit, AUTH_RATE_LIMITS } from '@/lib/auth-rate-limit';
import { getClientIpFromHeaders } from '@/lib/request-ip';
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

    const ip = getClientIpFromHeaders(req.headers);
    const ipLimit = await checkSharedRateLimit(
      `demo-checkout:ip:${ip}`,
      AUTH_RATE_LIMITS.demoCheckoutIp
    );
    if (!ipLimit.success) {
      return NextResponse.json(
        {
          code: 'rate_limited',
          error: 'Too many checkout attempts. Please try again later.',
        },
        {
          status: 429,
          headers: { 'Retry-After': String(Math.max(1, ipLimit.retryAfterSeconds)) },
        }
      );
    }

    // Re-read the user from the database so a suspended or deleted account
    // cannot place demo orders with an older JWT.
    const user = await getAuthenticatedUser();
    if (!user) {
      return NextResponse.json(
        { error: 'You must be signed in to check out.' },
        { status: 401 }
      );
    }

    const userLimit = await checkSharedRateLimit(
      `demo-checkout:user:${user.id}`,
      AUTH_RATE_LIMITS.demoCheckoutUser
    );
    if (!userLimit.success) {
      return NextResponse.json(
        {
          code: 'rate_limited',
          error: 'Too many checkout attempts. Please try again later.',
        },
        {
          status: 429,
          headers: { 'Retry-After': String(Math.max(1, userLimit.retryAfterSeconds)) },
        }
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
      userId: user.id,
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
