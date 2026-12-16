import {
  requestRefund,
  type RefundRepository,
  type RefundStripeAdapter,
  type RequestRefundResult,
} from './refund-service';

export type AdminRefundActor = {
  id: string;
  role: string;
};

export type AdminRefundParsedInput = {
  orderNumber: string;
  amountMinor: number;
  currency?: string;
  reason: string | null;
  idempotencyKey: string;
};

export type AdminRefundParseResult =
  | { ok: true; value: AdminRefundParsedInput }
  | { ok: false; code: 'INVALID_INPUT'; message: string };

function invalid(message: string): AdminRefundParseResult {
  return { ok: false, code: 'INVALID_INPUT', message };
}

export function parseAdminRefundInput(raw: unknown): AdminRefundParseResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return invalid('Refund request body must be an object.');
  }
  const input = raw as Record<string, unknown>;
  const orderNumber =
    typeof input.orderNumber === 'string' ? input.orderNumber.trim() : '';
  if (
    !orderNumber ||
    orderNumber.length > 100 ||
    !/^[A-Za-z0-9._-]+$/.test(orderNumber)
  ) {
    return invalid('A valid order number is required.');
  }

  const amountMinor = input.amountMinor;
  if (
    typeof amountMinor !== 'number' ||
    !Number.isInteger(amountMinor) ||
    !Number.isSafeInteger(amountMinor) ||
    amountMinor <= 0
  ) {
    return invalid('amountMinor must be a positive integer in minor units.');
  }

  let currency: string | undefined;
  if (input.currency !== undefined && input.currency !== null && input.currency !== '') {
    if (
      typeof input.currency !== 'string' ||
      !/^[A-Za-z]{3}$/.test(input.currency.trim())
    ) {
      return invalid('currency must be a 3-letter code.');
    }
    currency = input.currency.trim().toUpperCase();
  }

  let reason: string | null = null;
  if (input.reason !== undefined && input.reason !== null) {
    if (typeof input.reason !== 'string') {
      return invalid('reason must be a string.');
    }
    const trimmed = input.reason.trim();
    if (trimmed.length > 300) {
      return invalid('reason must be 300 characters or fewer.');
    }
    reason = trimmed || null;
  }

  const idempotencyKey =
    typeof input.idempotencyKey === 'string' ? input.idempotencyKey.trim() : '';
  if (
    !idempotencyKey ||
    idempotencyKey.length > 200 ||
    /[\u0000-\u001f\u007f]/.test(idempotencyKey)
  ) {
    return invalid('A valid idempotency key is required.');
  }

  return {
    ok: true,
    value: { orderNumber, amountMinor, currency, reason, idempotencyKey },
  };
}

export type AdminRefundDeps = {
  authorize: () => Promise<AdminRefundActor>;
  repository: RefundRepository;
  stripe: RefundStripeAdapter;
  now?: () => Date;
};

/**
 * Server-side admin refund handler. Authorization runs before input
 * validation and before any repository or Stripe call. Actor identity comes
 * only from the injected authorization callback, never from the request body.
 */
export async function executeAdminRefund(
  deps: AdminRefundDeps,
  rawInput: unknown
): Promise<RequestRefundResult> {
  const actor = await deps.authorize();
  if (!actor || typeof actor.id !== 'string' || !actor.id) {
    throw new Error('REFUND_ACTOR_MISSING');
  }

  const parsed = parseAdminRefundInput(rawInput);
  if (!parsed.ok) {
    return { ok: false, code: parsed.code, message: parsed.message };
  }

  try {
    return await requestRefund(deps.repository, deps.stripe, {
      orderNumber: parsed.value.orderNumber,
      amountMinor: parsed.value.amountMinor,
      currency: parsed.value.currency,
      reason: parsed.value.reason,
      idempotencyKey: parsed.value.idempotencyKey,
      actorUserId: actor.id,
      actorRole: actor.role,
      now: deps.now ? deps.now() : new Date(),
    });
  } catch {
    return {
      ok: false,
      code: 'REFUND_FAILED',
      message: 'Refund request failed. No provider call result is assumed.',
    };
  }
}
