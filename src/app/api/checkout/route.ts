import { NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import { readBoundedTextBody } from '@/lib/request-limits';
import {
  consoleCheckoutLogger,
  executeCheckout,
} from '@/lib/checkout-service';
import { createPrismaCheckoutRepository } from '@/lib/checkout-repository';
import { stripeCheckoutAdapter } from '@/lib/stripe';
import type { CheckoutResult } from '@/lib/checkout-types';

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

function normalizeShippingAddress(raw: unknown): Record<string, string> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const input = raw as Record<string, unknown>;

  const required = (key: 'address' | 'city' | 'postalCode', max: number) => {
    const value = input[key];
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > max) return null;
    return trimmed;
  };
  const optional = (key: string, max: number, pattern?: RegExp) => {
    const value = input[key];
    if (value === undefined || value === null) return '';
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    if (trimmed.length > max) return null;
    if (trimmed && pattern && !pattern.test(trimmed)) return null;
    return trimmed;
  };

  const address = required('address', 300);
  const city = required('city', 120);
  const postalCode = required('postalCode', 32);
  const fullName = optional('fullName', 150);
  const email = optional('email', 254);
  const phone = optional('phone', 40);
  if (
    address === null ||
    city === null ||
    postalCode === null ||
    fullName === null ||
    email === null ||
    phone === null
  ) {
    return null;
  }
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;

  return {
    ...(fullName ? { fullName } : {}),
    ...(email ? { email } : {}),
    ...(phone ? { phone } : {}),
    address,
    city,
    postalCode,
  };
}

export async function POST(req: Request) {
  try {
    // The /checkout page is already gated by middleware, but that only
    // protects page navigation. This endpoint can be hit directly, so it
    // needs its own server-side check — client-side gating alone isn't
    // trustworthy here.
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
        userId: session.user.id,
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
