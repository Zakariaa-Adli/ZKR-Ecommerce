import { NextResponse } from 'next/server';
import { revalidatePath } from 'next/cache';
import { requirePermission } from '@/lib/authz';
import { ForbiddenError, UnauthorizedError } from '@/lib/auth-errors';
import { executeAdminRefund } from '@/lib/admin-refund';
import { createPrismaRefundRepository } from '@/lib/refund-repository';
import { stripeRefundAdapter } from '@/lib/stripe';
import { readBoundedTextBody } from '@/lib/request-limits';
import { checkSharedRateLimit, AUTH_RATE_LIMITS } from '@/lib/auth-rate-limit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const REFUND_BODY_MAX_BYTES = 16 * 1024;

const ERROR_STATUS: Record<string, number> = {
  ORDER_NOT_FOUND: 404,
  INVALID_INPUT: 400,
  INVALID_AMOUNT: 400,
  CURRENCY_MISMATCH: 400,
  MISSING_PAYMENT_INTENT: 409,
  ORDER_NOT_REFUNDABLE: 409,
  EXCEEDS_REMAINING: 409,
  IDEMPOTENCY_CONFLICT: 409,
  STRIPE_REFUND_FAILED: 502,
  STRIPE_REFUND_UNCERTAIN: 502,
  REFUND_FAILED: 500,
};

export async function POST(request: Request) {
  // Authorization runs before the request body is read, validated or sent to
  // Stripe. The actor identity comes only from the authenticated session.
  let actor;
  try {
    actor = await requirePermission('refunds:write');
  } catch (error) {
    if (error instanceof UnauthorizedError) {
      return NextResponse.json(
        { error: 'You must be signed in to refund an order.' },
        { status: 401 }
      );
    }
    if (error instanceof ForbiddenError) {
      return NextResponse.json(
        { error: 'You do not have permission to refund orders.' },
        { status: 403 }
      );
    }
    return NextResponse.json(
      { error: 'Authorization check failed.' },
      { status: 500 }
    );
  }

  const limit = await checkSharedRateLimit(
    `refund:user:${actor.id}`,
    AUTH_RATE_LIMITS.refundAdmin
  );
  if (!limit.success) {
    return NextResponse.json(
      { error: 'Too many refund requests. Please try again later.' },
      {
        status: 429,
        headers: { 'Retry-After': String(Math.max(1, limit.retryAfterSeconds)) },
      }
    );
  }

  const bodyResult = await readBoundedTextBody(request, {
    maxBytes: REFUND_BODY_MAX_BYTES,
    requireJson: true,
  });
  if (!bodyResult.ok) {
    return NextResponse.json(
      { error: bodyResult.error },
      { status: bodyResult.status }
    );
  }

  let raw: unknown;
  try {
    raw = bodyResult.text ? JSON.parse(bodyResult.text) : null;
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
  }

  const result = await executeAdminRefund(
    {
      authorize: async () => ({ id: actor.id, role: actor.role }),
      repository: createPrismaRefundRepository(),
      stripe: stripeRefundAdapter,
      now: () => new Date(),
    },
    raw
  );

  if (result.ok) {
    revalidatePath('/admin/orders');
    revalidatePath(`/admin/orders/${result.refund.orderNumber}`);
    revalidatePath('/account/orders');
    revalidatePath(`/account/orders/${result.refund.orderNumber}`);
    return NextResponse.json({ ok: true, refund: result.refund });
  }

  return NextResponse.json(
    { ok: false, code: result.code, error: result.message },
    { status: ERROR_STATUS[result.code] ?? 400 }
  );
}
