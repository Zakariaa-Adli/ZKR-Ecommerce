import {
  classifyStripeCreationFailure,
  sanitizeStripeFailure,
} from './checkout-idempotency';
import {
  mapStripeRefundStatus,
  validateRefundAmount,
  type MoneyInput,
} from './refund-policy';

export type RefundRecord = {
  id: string;
  orderId: string;
  orderNumber: string;
  paymentAttemptId: string | null;
  paymentIntentId: string;
  stripeRefundId: string | null;
  stripeChargeId: string | null;
  amountMinor: number;
  currency: string;
  status: 'PENDING' | 'SUCCEEDED' | 'FAILED' | 'CANCELED';
  idempotencyKey: string | null;
  reason: string | null;
  failureReason: string | null;
};

export type RefundOrderSnapshot = {
  id: string;
  orderNumber: string;
  paymentStatus: string;
  total: MoneyInput;
  currency: string;
  paymentId: string | null;
  amountRefundedMinor: number;
  userEmail?: string | null;
  paymentAttempts: Array<{
    id: string;
    status: string;
    stripePaymentIntentId: string | null;
  }>;
};

export type CreatePendingRefundResult =
  | {
      ok: true;
      refund: RefundRecord;
      existing: boolean;
      needsStripeCall: boolean;
    }
  | {
      ok: false;
      code:
        | 'ORDER_NOT_FOUND'
        | 'ORDER_NOT_REFUNDABLE'
        | 'INVALID_AMOUNT'
        | 'EXCEEDS_REMAINING'
        | 'CURRENCY_MISMATCH'
        | 'MISSING_PAYMENT_INTENT'
        | 'IDEMPOTENCY_CONFLICT';
      message: string;
    };

export type ApplyVerifiedRefundResult =
  | { status: 'applied'; fullRefund: boolean }
  | { status: 'already_applied'; fullRefund: boolean }
  | { status: 'failed_recorded' }
  | { status: 'ignored'; reason: string }
  | { status: 'needs_review'; reason: string; refundId?: string; orderId?: string };
export type RefundWebhookApplyResult =
  | ApplyVerifiedRefundResult
  | { status: 'not_found' };

export type VerifiedRefundShape = {
  id: string;
  status: string;
  amount: number;
  currency: string;
  payment_intent: string | null;
  charge?: string | null;
  livemode?: boolean | null;
  failure_reason?: string | null;
  metadata?: Record<string, string> | null;
};

export type StripeChargeRefundsShape = {
  id: string;
  livemode?: boolean | null;
  payment_intent: string | null;
  amount: number;
  amount_refunded: number;
  currency: string;
  refunded: boolean;
  refundIds: string[];
};

export interface RefundRepository {
  createPending(input: {
    orderNumber: string;
    amountMinor: number;
    currency?: string;
    reason: string | null;
    idempotencyKey: string;
    actorUserId: string;
    actorRole: string;
    now: Date;
  }): Promise<CreatePendingRefundResult>;
  attachStripeRefund(input: {
    refundId: string;
    stripeRefundId: string;
    stripeChargeId: string | null;
    stripeStatus: string;
    now: Date;
  }): Promise<RefundRecord>;
  markCreationUncertain(input: {
    refundId: string;
    failureReason: string;
    now: Date;
  }): Promise<void>;
  markCreationFailed(input: {
    refundId: string;
    failureReason: string;
    now: Date;
  }): Promise<void>;
  applyVerifiedRefund(input: {
    eventId: string;
    stripeRefund: VerifiedRefundShape;
    expectedLivemode: boolean;
    now: Date;
  }): Promise<RefundWebhookApplyResult>;
}

export type RefundStripeAdapter = {
  createRefund(input: {
    paymentIntentId: string;
    amountMinor: number;
    currency: string;
    idempotencyKey: string;
    metadata: Record<string, string>;
  }): Promise<VerifiedRefundShape>;
  retrieveRefund(refundId: string): Promise<VerifiedRefundShape>;
  retrieveCharge(chargeId: string): Promise<StripeChargeRefundsShape>;
};

export type RequestRefundResult =
  | {
      ok: true;
      refund: RefundRecord;
      needsReview?: boolean;
    }
  | {
      ok: false;
      code:
        | 'ORDER_NOT_FOUND'
        | 'ORDER_NOT_REFUNDABLE'
        | 'INVALID_AMOUNT'
        | 'EXCEEDS_REMAINING'
        | 'CURRENCY_MISMATCH'
        | 'MISSING_PAYMENT_INTENT'
        | 'IDEMPOTENCY_CONFLICT'
        | 'STRIPE_REFUND_FAILED'
        | 'STRIPE_REFUND_UNCERTAIN'
        | 'INVALID_INPUT'
        | 'REFUND_FAILED';
      message: string;
    };

export async function requestRefund(
  repository: RefundRepository,
  stripe: RefundStripeAdapter,
  input: {
    orderNumber: string;
    amountMinor: number;
    currency?: string;
    reason?: string | null;
    idempotencyKey: string;
    actorUserId: string;
    actorRole: string;
    now?: Date;
  }
): Promise<RequestRefundResult> {
  if (!input.idempotencyKey || input.idempotencyKey.length > 200) {
    return {
      ok: false,
      code: 'IDEMPOTENCY_CONFLICT',
      message: 'A valid refund idempotency key is required.',
    };
  }

  const now = input.now ?? new Date();
  const created = await repository.createPending({
    orderNumber: input.orderNumber,
    amountMinor: input.amountMinor,
    currency: input.currency,
    reason: input.reason ? input.reason.slice(0, 300) : null,
    idempotencyKey: input.idempotencyKey,
    actorUserId: input.actorUserId,
    actorRole: input.actorRole,
    now,
  });

  if (!created.ok) {
    return {
      ok: false,
      code: created.code,
      message: created.message,
    };
  }

  if (!created.needsStripeCall) {
    return { ok: true, refund: created.refund };
  }

  try {
    const stripeRefund = await stripe.createRefund({
      paymentIntentId: created.refund.paymentIntentId,
      amountMinor: created.refund.amountMinor,
      currency: created.refund.currency.toLowerCase(),
      idempotencyKey: `zkr-refund:${created.refund.orderId}:${created.refund.idempotencyKey}`,
      metadata: {
        refundDbId: created.refund.id,
        orderDbId: created.refund.orderId,
        orderNumber: created.refund.orderNumber,
      },
    });

    const updated = await repository.attachStripeRefund({
      refundId: created.refund.id,
      stripeRefundId: stripeRefund.id,
      stripeChargeId:
        typeof stripeRefund.charge === 'string' ? stripeRefund.charge : null,
      stripeStatus: stripeRefund.status,
      now,
    });

    const mapped = mapStripeRefundStatus(stripeRefund.status);
    if (mapped === 'FAILED' || mapped === 'CANCELED') {
      return {
        ok: false,
        code: 'STRIPE_REFUND_FAILED',
        message: 'Stripe rejected the refund.',
      };
    }

    return { ok: true, refund: updated };
  } catch (error) {
    const classification = classifyStripeCreationFailure(error);
    const safe = sanitizeStripeFailure(error);
    const failureReason = `STRIPE_REFUND_${classification.code}`.slice(0, 300);

    if (classification.kind === 'definitive') {
      await repository.markCreationFailed({
        refundId: created.refund.id,
        failureReason,
        now,
      });
      return {
        ok: false,
        code: 'STRIPE_REFUND_FAILED',
        message: 'Stripe rejected the refund.',
      };
    }

    await repository.markCreationUncertain({
      refundId: created.refund.id,
      failureReason: `STRIPE_REFUND_UNCERTAIN:${failureReason}:${safe.lastError ?? 'uncertain'}`.slice(0, 300),
      now,
    });
    return {
      ok: false,
      code: 'STRIPE_REFUND_UNCERTAIN',
      message: 'Refund outcome is uncertain and needs reconciliation.',
    };
  }
}

export type RefundWebhookEventShape = {
  id: string;
  type: string;
  created: number;
  livemode?: boolean | null;
  data: { object: Record<string, unknown> };
};

export type RefundWebhookDeps = {
  repository: RefundRepository;
  stripe: RefundStripeAdapter;
  expectedLivemode?: boolean;
};

export const REFUND_WEBHOOK_EVENT_TYPES = new Set([
  'refund.created',
  'refund.updated',
  'refund.failed',
  'charge.refunded',
]);

export type RefundWebhookOutcome =
  | { status: 'processed'; reason?: string }
  | { status: 'already_processed'; reason?: string }
  | {
      status: 'needs_review';
      reason: string;
      diagnostics: Record<string, unknown>;
      refundId?: string;
      orderId?: string;
    }
  | { status: 'ignored'; reason: string }
  | { status: 'retry'; error: unknown };

function isLivemodeMismatch(
  value: boolean | null | undefined,
  expected: boolean
): boolean {
  return value !== undefined && value !== null && value !== expected;
}

export async function processVerifiedRefundEvent(
  deps: RefundWebhookDeps,
  event: RefundWebhookEventShape,
  now: Date
): Promise<RefundWebhookOutcome> {
  const expectedLivemode = deps.expectedLivemode ?? false;

  if (isLivemodeMismatch(event.livemode, expectedLivemode)) {
    return {
      status: 'needs_review',
      reason: 'REFUND_EVENT_LIVEMODE_MISMATCH',
      diagnostics: { eventId: event.id, type: event.type },
    };
  }

  try {
    let refundIds: string[] = [];
    if (event.type === 'charge.refunded') {
      const chargeId =
        typeof event.data.object.id === 'string' ? event.data.object.id : '';
      if (!chargeId) {
        return {
          status: 'needs_review',
          reason: 'REFUND_CHARGE_ID_MISSING',
          diagnostics: { eventId: event.id },
        };
      }
      const charge = await deps.stripe.retrieveCharge(chargeId);
      if (isLivemodeMismatch(charge.livemode, expectedLivemode)) {
        return {
          status: 'needs_review',
          reason: 'REFUND_CHARGE_LIVEMODE_MISMATCH',
          diagnostics: { eventId: event.id },
        };
      }
      refundIds = charge.refundIds;
      if (refundIds.length === 0) {
        return {
          status: 'needs_review',
          reason: 'REFUND_CHARGE_HAS_NO_REFUNDS',
          diagnostics: { eventId: event.id },
        };
      }
    } else {
      const refundId =
        typeof event.data.object.id === 'string'
          ? event.data.object.id
          : '';
      if (!refundId) {
        return {
          status: 'needs_review',
          reason: 'REFUND_ID_MISSING',
          diagnostics: { eventId: event.id },
        };
      }
      refundIds = [refundId];
    }

    let appliedCount = 0;
    let alreadyCount = 0;
    let failedRecorded = 0;
    let ignoredReason: string | null = null;
    let fullRefund = false;
    let needsReview: {
      reason: string;
      diagnostics: Record<string, unknown>;
      refundId?: string;
      orderId?: string;
    } | null = null;

    for (const refundId of refundIds) {
      const stripeRefund = await deps.stripe.retrieveRefund(refundId);
      if (isLivemodeMismatch(stripeRefund.livemode, expectedLivemode)) {
        needsReview = {
          reason: 'REFUND_LIVEMODE_MISMATCH',
          diagnostics: { eventId: event.id, refundId },
        };
        break;
      }

      const result = await deps.repository.applyVerifiedRefund({
        eventId: event.id,
        stripeRefund,
        expectedLivemode,
        now,
      });

      if (result.status === 'not_found') {
        return {
          status: 'retry',
          error: Object.assign(new Error('REFUND_NOT_FOUND_LOCALLY'), {
            name: 'RefundNotFoundRetryable',
          }),
        };
      }
      if (result.status === 'needs_review') {
        needsReview = {
          reason: result.reason,
          diagnostics: {
            eventId: event.id,
            refundId,
            ...(result.refundId ? { localRefundId: result.refundId } : {}),
            ...(result.orderId ? { localOrderId: result.orderId } : {}),
          },
          refundId: result.refundId,
          orderId: result.orderId,
        };
        break;
      }
      if (result.status === 'ignored') {
        ignoredReason = result.reason;
        continue;
      }
      if (result.status === 'failed_recorded') {
        failedRecorded += 1;
        continue;
      }
      if (result.status === 'already_applied') {
        alreadyCount += 1;
        fullRefund = result.fullRefund;
        continue;
      }
      appliedCount += 1;
      fullRefund = result.fullRefund;
    }

    if (needsReview) {
      return { status: 'needs_review', ...needsReview };
    }
    if (appliedCount + failedRecorded > 0) {
      return {
        status: 'processed',
        reason: fullRefund ? 'FULL_REFUND' : undefined,
      };
    }
    if (alreadyCount > 0) {
      return {
        status: 'already_processed',
        reason: fullRefund ? 'FULL_REFUND' : undefined,
      };
    }
    return {
      status: 'ignored',
      reason: ignoredReason ?? 'NO_REFUND_STATE_CHANGE',
    };
  } catch (error) {
    const classification = classifyStripeCreationFailure(error);
    if (
      classification.kind === 'definitive' ||
      classification.kind === 'review'
    ) {
      return {
        status: 'needs_review',
        reason: `REFUND_RETRIEVE_${classification.code}`,
        diagnostics: { eventId: event.id, type: event.type },
      };
    }
    return { status: 'retry', error };
  }
}

export { validateRefundAmount };
