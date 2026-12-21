import { NextResponse } from 'next/server';
import { readBoundedTextBody } from '@/lib/request-limits';
import { getAuthenticatedUser } from '@/lib/authz';
import { checkSharedRateLimit, AUTH_RATE_LIMITS } from '@/lib/auth-rate-limit';
import { getClientIpFromHeaders } from '@/lib/request-ip';
import {
  consoleCheckoutLogger,
  executeCheckout,
} from '@/lib/checkout-service';
import { createPrismaCheckoutRepository } from '@/lib/checkout-repository';
import { stripeCheckoutAdapter } from '@/lib/stripe';
import type { CheckoutResult } from '@/lib/checkout-types';
import { normalizeShippingAddress } from '@/lib/checkout-address';

function toResponse(result: CheckoutResult) {
  switch (result.state) {
    case 'open':
      return NextResponse.json(
        {
          status: 'open',
          url: result.url,
          orderNumber: result.orderNumber,
          attemptId: result.attemptId,
          reused: result.reused,
        },
        { status: result.statusCode }
      );

    case 'paid':
      return NextResponse.json(
        {
          status: 'paid',
          orderNumber: result.orderNumber,
          attemptId: result.attemptId,
        },
        { status: result.statusCode }
      );

    case 'processing':
      return NextResponse.json(
        {
          status: 'processing',
          message: result.message,
          error: result.message,
          orderNumber: result.orderNumber,
          attemptId: result.attemptId,
        },
        { status: result.statusCode }
      );

    case 'creating':
      return NextResponse.json(
        {
          status: 'creating',
          retryable: result.retryable,
          code: result.code,
          error: result.message,
          orderNumber: result.orderNumber,
          attemptId: result.attemptId,
        },
        { status: result.statusCode }
      );

    case 'review':
      return NextResponse.json(
        {
          status: 'needs_review',
          code: result.code,
          error: result.message,
          orderNumber: result.orderNumber,
          attemptId: result.attemptId,
        },
        { status: result.statusCode }
      );

    case 'terminal':
      return NextResponse.json(
        {
          status: result.status.toLowerCase(),
          code: result.code,
          error: result.message,
          orderNumber: result.orderNumber,
          attemptId: result.attemptId,
        },
        { status: result.statusCode }
      );

    case 'failed':
      return NextResponse.json(
        {
          code: result.code,
          error: result.message,
          retryable: result.retryable ?? false,
          ...(result.orderNumber ? { orderNumber: result.orderNumber } : {}),
          ...(result.attemptId ? { attemptId: result.attemptId } : {}),
        },
        { status: result.statusCode }
      );
  }
}

export async function POST(req: Request) {
  try {
    // Rate limit before any database or Stripe work. The IP bucket covers
    // anonymous probing; the user bucket covers authenticated retries.
    const ip = getClientIpFromHeaders(req.headers);
    const ipLimit = await checkSharedRateLimit(
      `checkout:ip:${ip}`,
      AUTH_RATE_LIMITS.checkoutIp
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
    // cannot check out with an older JWT.
    const user = await getAuthenticatedUser();
    if (!user) {
      return NextResponse.json(
        { error: 'You must be signed in to check out.' },
        { status: 401 }
      );
    }

    const userLimit = await checkSharedRateLimit(
      `checkout:user:${user.id}`,
      AUTH_RATE_LIMITS.checkoutUser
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
      return NextResponse.json(
        { error: 'Cart is empty' },
        { status: 400 }
      );
    }

    const normalizedShipping = normalizeShippingAddress(shippingAddress);
    if (!normalizedShipping) {
      return NextResponse.json(
        { error: 'A complete shipping address is required' },
        { status: 400 }
      );
    }

    const idempotencyKey = req.headers.get('idempotency-key') ?? '';

    const result = await executeCheckout(
      {
        repository: createPrismaCheckoutRepository(),
        stripe: stripeCheckoutAdapter,
        appUrl: process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000',
        clock: () => new Date(),
        logger: consoleCheckoutLogger,
      },
      {
        userId: user.id,
        idempotencyKey,
        items: items.map((item: any) => ({
          productId: item?.productId,
          variantId: item?.variantId || undefined,
          quantity: item?.quantity,
        })),
        shippingAddress: normalizedShipping,
        paymentMethod: 'card',
      }
    );

    return toResponse(result);
  } catch (error: any) {
    consoleCheckoutLogger.error('checkout.route_error', {
      errorCode:
        typeof error?.code === 'string'
          ? error.code
          : typeof error?.name === 'string'
            ? error.name
            : 'UnknownError',
    });

    return NextResponse.json(
      { error: 'Checkout failed. Please try again.' },
      { status: 500 }
    );
  }
}
