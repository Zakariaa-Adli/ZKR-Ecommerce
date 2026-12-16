import type { CheckoutLogger } from './checkout-types';
import {
  processVerifiedRefundEvent,
  REFUND_WEBHOOK_EVENT_TYPES,
  type RefundWebhookDeps,
} from './refund-service';
import type { StripeCheckoutSession } from './checkout-types';
import {
  classifyStripeCreationFailure,
  sanitizeStripeFailure,
} from './checkout-idempotency';
import {
  expectedStripeLivemode,
  safeVerificationDiagnostics,
  verifyPaymentConfirmation,
  verifySessionAssociation,
  type PaymentConfirmationOrder,
  type StripePaymentIntentShape,
} from './payment-verification';

export type WebhookEventStatusValue =
  | 'RECEIVED'
  | 'PROCESSING'
  | 'PROCESSED'
  | 'FAILED'
  | 'DEAD_LETTER'
  | 'NEEDS_REVIEW'
  | 'IGNORED';

export type WebhookEventRecord = {
  id: string;
  provider: string;
  eventId: string;
  type: string;
  eventCreatedAt: Date;
  status: WebhookEventStatusValue;
  attempts: number;
  nextAttemptAt: Date | null;
  leaseExpiresAt: Date | null;
  lastError: string | null;
  processedAt: Date | null;
};

export type WebhookAttemptRecord = {
  id: string;
  orderId: string;
  userId: string;
  status: string;
  stripeSessionId: string | null;
  stripePaymentIntentId: string | null;
  needsReview: boolean;
  needReviewReason?: string | null;
  amountMinor: number;
  currency: string;
  order: PaymentConfirmationOrder & {
    userEmail?: string | null;
  };
};

export type StripeWebhookEventShape = {
  id: string;
  type: string;
  created: number;
  livemode?: boolean | null;
  data: {
    object: Record<string, unknown>;
  };
};

export type PaymentWebhookStripeAdapter = {
  verifyWebhook(
    rawBody: string,
    signature: string
  ): Promise<StripeWebhookEventShape>;
  retrieveSession(sessionId: string): Promise<StripeCheckoutSession>;
  retrievePaymentIntent(
    paymentIntentId: string
  ): Promise<StripePaymentIntentShape>;
};

export type ConfirmPaidResult =
  | 'confirmed'
  | 'already_confirmed'
  | 'conflict';

export type ReleaseExpiredResult =
  | 'released'
  | 'already_closed'
  | 'already_paid'
  | 'not_found';

export interface PaymentWebhookRepository {
  recordEvent(input: {
    provider: string;
    eventId: string;
    type: string;
    eventCreatedAt: Date;
    payload: unknown;
  }): Promise<{ event: WebhookEventRecord; created: boolean }>;
  claimEvent(input: {
    provider: string;
    eventId: string;
    now: Date;
    leaseMs: number;
  }): Promise<WebhookEventRecord | null>;
  findAttemptBySessionId(sessionId: string): Promise<WebhookAttemptRecord | null>;
  findAttemptById(attemptId: string): Promise<WebhookAttemptRecord | null>;
  markEventProcessed(eventId: string, now: Date): Promise<void>;
  markEventIgnored(eventId: string, reason: string, now: Date): Promise<void>;
  markEventNeedsReview(input: {
    eventId: string;
    reason: string;
    diagnostics: Record<string, unknown>;
    now: Date;
    attemptId?: string | null;
    orderId?: string | null;
    refundId?: string | null;
  }): Promise<void>;
  markEventRetry(input: {
    eventId: string;
    error: string;
    now: Date;
    maxAttempts: number;
    baseDelayMs: number;
  }): Promise<'FAILED' | 'DEAD_LETTER'>;
  confirmPaid(input: {
    eventId: string;
    attemptId: string;
    orderId: string;
    sessionId: string;
    paymentIntentId: string;
    now: Date;
  }): Promise<ConfirmPaidResult>;
  releaseExpired(input: {
    eventId: string;
    orderNumber: string;
    attemptStatus: 'EXPIRED' | 'FAILED';
    failureCode: string;
    now: Date;
  }): Promise<ReleaseExpiredResult>;
}

export type PaymentWebhookDeps = {
  repository: PaymentWebhookRepository;
  stripe: PaymentWebhookStripeAdapter;
  refunds?: RefundWebhookDeps;
  logger?: CheckoutLogger;
  now?: () => Date;
  expectedLivemode?: boolean;
  leaseMs?: number;
  maxAttempts?: number;
  baseRetryDelayMs?: number;
};

export type WebhookOutcome = {
  statusCode: number;
  body: {
    received: boolean;
    status: string;
    reason?: string;
  };
};

const noopLogger: CheckoutLogger = {
  info() {},
  warn() {},
  error() {},
};

const PAID_EVENT_TYPES = new Set([
  'checkout.session.completed',
  'checkout.session.async_payment_succeeded',
]);

const RELEASE_EVENT_TYPES = new Set([
  'checkout.session.expired',
  'checkout.session.async_payment_failed',
]);

function stringField(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null;
}

function errorCode(error: unknown): string {
  if (!error || typeof error !== 'object') return 'UnknownError';
  const record = error as { code?: unknown; name?: unknown };
  if (typeof record.code === 'string') return record.code;
  if (typeof record.name === 'string') return record.name;
  return 'UnknownError';
}

async function markRetryOrDeadLetter(
  deps: PaymentWebhookDeps,
  eventId: string,
  error: unknown,
  now: Date,
  logger: CheckoutLogger
): Promise<WebhookOutcome> {
  const result = await deps.repository.markEventRetry({
    eventId,
    error: `HANDLER_${errorCode(error)}`.slice(0, 300),
    now,
    maxAttempts: deps.maxAttempts ?? 5,
    baseDelayMs: deps.baseRetryDelayMs ?? 60_000,
  });
  logger.error('payment.webhook_retry', {
    eventId,
    outcome: result,
    errorCode: errorCode(error),
  });
  return {
    statusCode: result === 'DEAD_LETTER' ? 200 : 500,
    body: {
      received: true,
      status: result === 'DEAD_LETTER' ? 'dead_letter' : 'retry_scheduled',
    },
  };
}

export async function processStripeWebhook(
  deps: PaymentWebhookDeps,
  input: { rawBody: string; signature: string | null }
): Promise<WebhookOutcome> {
  const logger = deps.logger ?? noopLogger;
  const clock = deps.now ?? (() => new Date());
  const expectedLivemode =
    deps.expectedLivemode ?? expectedStripeLivemode();

  if (!input.signature) {
    return {
      statusCode: 400,
      body: { received: false, status: 'missing_signature' },
    };
  }

  let event: StripeWebhookEventShape;
  try {
    event = await deps.stripe.verifyWebhook(input.rawBody, input.signature);
  } catch (error) {
    logger.warn('payment.webhook_signature_invalid', {
      errorCode: errorCode(error),
    });
    return {
      statusCode: 400,
      body: { received: false, status: 'invalid_signature' },
    };
  }

  if (
    !event ||
    typeof event.id !== 'string' ||
    !event.id ||
    typeof event.type !== 'string' ||
    !event.type ||
    typeof event.created !== 'number' ||
    !event.data ||
    !event.data.object
  ) {
    return {
      statusCode: 400,
      body: { received: false, status: 'invalid_event' },
    };
  }

  const now = clock();
  let recorded: { event: WebhookEventRecord; created: boolean };
  try {
    recorded = await deps.repository.recordEvent({
      provider: 'stripe',
      eventId: event.id,
      type: event.type,
      eventCreatedAt: new Date(event.created * 1000),
      payload: event,
    });
  } catch (error) {
    logger.error('payment.webhook_record_failed', {
      errorCode: errorCode(error),
    });
    return {
      statusCode: 500,
      body: { received: false, status: 'storage_error' },
    };
  }

  const terminalStatuses: WebhookEventStatusValue[] = [
    'PROCESSED',
    'IGNORED',
    'NEEDS_REVIEW',
    'DEAD_LETTER',
  ];
  if (
    !recorded.created &&
    terminalStatuses.includes(recorded.event.status)
  ) {
    return {
      statusCode: 200,
      body: {
        received: true,
        status: recorded.event.status.toLowerCase(),
      },
    };
  }

  let claimed: WebhookEventRecord | null;
  try {
    claimed = await deps.repository.claimEvent({
      provider: 'stripe',
      eventId: event.id,
      now,
      leaseMs: deps.leaseMs ?? 60_000,
    });
  } catch (error) {
    logger.error('payment.webhook_claim_failed', {
      errorCode: errorCode(error),
    });
    return {
      statusCode: 500,
      body: { received: true, status: 'claim_failed' },
    };
  }

  if (!claimed) {
    return {
      statusCode: 200,
      body: { received: true, status: 'processing' },
    };
  }

  if (REFUND_WEBHOOK_EVENT_TYPES.has(event.type)) {
    if (!deps.refunds) {
      await deps.repository.markEventIgnored(
        event.id,
        'REFUNDS_NOT_CONFIGURED',
        now
      );
      return {
        statusCode: 200,
        body: { received: true, status: 'ignored' },
      };
    }

    try {
      const outcome = await processVerifiedRefundEvent(
        deps.refunds,
        event,
        now
      );
      if (outcome.status === 'needs_review') {
        await deps.repository.markEventNeedsReview({
          eventId: event.id,
          reason: outcome.reason,
          diagnostics: outcome.diagnostics,
          now,
          refundId: outcome.refundId,
          orderId: outcome.orderId,
        });
        logger.warn('payment.refund_webhook_needs_review', {
          eventId: event.id,
          reason: outcome.reason,
        });
        return {
          statusCode: 200,
          body: {
            received: true,
            status: 'needs_review',
            reason: outcome.reason,
          },
        };
      }
      if (outcome.status === 'ignored') {
        await deps.repository.markEventIgnored(
          event.id,
          outcome.reason,
          now
        );
        return {
          statusCode: 200,
          body: { received: true, status: 'ignored' },
        };
      }
      if (outcome.status === 'retry') {
        return markRetryOrDeadLetter(
          deps,
          event.id,
          outcome.error,
          now,
          logger
        );
      }
      await deps.repository.markEventProcessed(event.id, now);
      return {
        statusCode: 200,
        body: {
          received: true,
          status:
            outcome.status === 'already_processed'
              ? 'already_processed'
              : 'refund_processed',
        },
      };
    } catch (error) {
      return markRetryOrDeadLetter(deps, event.id, error, now, logger);
    }
  }

  const eventSession = event.data.object;
  const sessionId = stringField(eventSession.id);
  if (!sessionId) {
    await deps.repository.markEventNeedsReview({
      eventId: event.id,
      reason: 'EVENT_SESSION_ID_MISSING',
      diagnostics: safeVerificationDiagnostics(event.id, 'EVENT_SESSION_ID_MISSING'),
      now,
    });
    return {
      statusCode: 200,
      body: { received: true, status: 'needs_review' },
    };
  }

  try {
    if (PAID_EVENT_TYPES.has(event.type)) {
      const known = await deps.repository.findAttemptBySessionId(sessionId);
      if (
        known &&
        known.status === 'PAID' &&
        known.order.paymentStatus === 'PAID' &&
        known.stripeSessionId === sessionId
      ) {
        await deps.repository.markEventIgnored(
          event.id,
          'ALREADY_CONFIRMED',
          now
        );
        return {
          statusCode: 200,
          body: { received: true, status: 'ignored' },
        };
      }

      let session: StripeCheckoutSession;
      let paymentIntent: StripePaymentIntentShape | null = null;
      try {
        session = await deps.stripe.retrieveSession(sessionId);
        const rawPi = (session as StripeCheckoutSession & {
          payment_intent?: unknown;
        }).payment_intent;
        const piId =
          typeof rawPi === 'string'
            ? rawPi
            : rawPi &&
                typeof rawPi === 'object' &&
                typeof (rawPi as { id?: unknown }).id === 'string'
              ? ((rawPi as { id: string }).id)
              : null;
        if (piId) {
          paymentIntent = await deps.stripe.retrievePaymentIntent(piId);
        }
      } catch (error) {
        const classification = classifyStripeCreationFailure(error);
        if (
          classification.kind === 'definitive' ||
          classification.kind === 'review'
        ) {
          const reason = `STRIPE_RETRIEVE_${classification.code}`;
          const safe = sanitizeStripeFailure(error);
          await deps.repository.markEventNeedsReview({
            eventId: event.id,
            reason,
            diagnostics: {
              ...safeVerificationDiagnostics(event.id, reason, {
                attemptId: known?.id,
                orderId: known?.order.id,
              }),
              lastError: safe.lastError,
            },
            now,
            attemptId: known?.id,
            orderId: known?.order.id,
          });
          return {
            statusCode: 200,
            body: { received: true, status: 'needs_review', reason },
          };
        }
        return markRetryOrDeadLetter(deps, event.id, error, now, logger);
      }

      let attempt =
        known ?? (await deps.repository.findAttemptBySessionId(session.id));
      if (
        !attempt &&
        typeof session.metadata?.attemptId === 'string' &&
        session.metadata.attemptId
      ) {
        attempt = await deps.repository.findAttemptById(
          session.metadata.attemptId
        );
      }

      if (!attempt) {
        const reason = 'ATTEMPT_NOT_FOUND';
        await deps.repository.markEventNeedsReview({
          eventId: event.id,
          reason,
          diagnostics: safeVerificationDiagnostics(event.id, reason),
          now,
        });
        return {
          statusCode: 200,
          body: { received: true, status: 'needs_review', reason },
        };
      }

      const verification = verifyPaymentConfirmation({
        session,
        paymentIntent,
        attempt,
        eventLivemode: event.livemode,
        expectedLivemode,
      });

      if (!verification.ok) {
        const reason = `PAYMENT_VERIFICATION_${verification.reason}`;
        await deps.repository.markEventNeedsReview({
          eventId: event.id,
          reason,
          diagnostics: safeVerificationDiagnostics(event.id, reason, {
            attemptId: attempt.id,
            orderId: attempt.order.id,
          }),
          now,
          attemptId: attempt.id,
          orderId: attempt.order.id,
        });
        logger.warn('payment.webhook_needs_review', {
          eventId: event.id,
          attemptId: attempt.id,
          reason,
        });
        return {
          statusCode: 200,
          body: { received: true, status: 'needs_review', reason },
        };
      }

      const rawPi = (session as StripeCheckoutSession & {
        payment_intent?: unknown;
      }).payment_intent;
      const paymentIntentId =
        typeof rawPi === 'string'
          ? rawPi
          : (rawPi as { id?: string } | null | undefined)?.id ?? '';
      if (!paymentIntentId || !paymentIntent) {
        const reason = 'PAYMENT_INTENT_ID_MISSING';
        await deps.repository.markEventNeedsReview({
          eventId: event.id,
          reason,
          diagnostics: safeVerificationDiagnostics(event.id, reason, {
            attemptId: attempt.id,
            orderId: attempt.order.id,
          }),
          now,
          attemptId: attempt.id,
          orderId: attempt.order.id,
        });
        return {
          statusCode: 200,
          body: { received: true, status: 'needs_review', reason },
        };
      }

      const result = await deps.repository.confirmPaid({
        eventId: event.id,
        attemptId: attempt.id,
        orderId: attempt.order.id,
        sessionId: session.id,
        paymentIntentId,
        now,
      });

      if (result === 'conflict') {
        const reason = 'PAYMENT_TRANSITION_CONFLICT';
        await deps.repository.markEventNeedsReview({
          eventId: event.id,
          reason,
          diagnostics: safeVerificationDiagnostics(event.id, reason, {
            attemptId: attempt.id,
            orderId: attempt.order.id,
          }),
          now,
          attemptId: attempt.id,
          orderId: attempt.order.id,
        });
        return {
          statusCode: 200,
          body: { received: true, status: 'needs_review', reason },
        };
      }

      logger.info('payment.webhook_confirmed', {
        eventId: event.id,
        attemptId: attempt.id,
        result,
      });
      return {
        statusCode: 200,
        body: { received: true, status: result },
      };
    }

    if (RELEASE_EVENT_TYPES.has(event.type)) {
      let session: StripeCheckoutSession;
      try {
        session = await deps.stripe.retrieveSession(sessionId);
      } catch (error) {
        const classification = classifyStripeCreationFailure(error);
        if (
          classification.kind === 'definitive' ||
          classification.kind === 'review'
        ) {
          const reason = `STRIPE_RETRIEVE_${classification.code}`;
          await deps.repository.markEventNeedsReview({
            eventId: event.id,
            reason,
            diagnostics: safeVerificationDiagnostics(event.id, reason),
            now,
          });
          return {
            statusCode: 200,
            body: { received: true, status: 'needs_review', reason },
          };
        }
        return markRetryOrDeadLetter(deps, event.id, error, now, logger);
      }

      if (
        event.livemode !== undefined &&
        event.livemode !== null &&
        event.livemode !== expectedLivemode
      ) {
        const reason = 'EVENT_LIVEMODE_MISMATCH';
        await deps.repository.markEventNeedsReview({
          eventId: event.id,
          reason,
          diagnostics: safeVerificationDiagnostics(event.id, reason),
          now,
        });
        return {
          statusCode: 200,
          body: { received: true, status: 'needs_review', reason },
        };
      }

      let attempt =
        (await deps.repository.findAttemptBySessionId(sessionId)) ??
        (typeof session.metadata?.attemptId === 'string'
          ? await deps.repository.findAttemptById(
              session.metadata.attemptId
            )
          : null);

      if (!attempt) {
        const reason = 'ATTEMPT_NOT_FOUND';
        await deps.repository.markEventNeedsReview({
          eventId: event.id,
          reason,
          diagnostics: safeVerificationDiagnostics(event.id, reason),
          now,
        });
        return {
          statusCode: 200,
          body: { received: true, status: 'needs_review', reason },
        };
      }

      const association = verifySessionAssociation({
        session,
        attempt,
        expectedLivemode,
      });
      if (!association.ok) {
        const reason = `RELEASE_VERIFICATION_${association.reason}`;
        await deps.repository.markEventNeedsReview({
          eventId: event.id,
          reason,
          diagnostics: safeVerificationDiagnostics(event.id, reason, {
            attemptId: attempt.id,
            orderId: attempt.order.id,
          }),
          now,
          attemptId: attempt.id,
          orderId: attempt.order.id,
        });
        return {
          statusCode: 200,
          body: { received: true, status: 'needs_review', reason },
        };
      }

      if (session.payment_status === 'paid') {
        const reason = 'PAID_SESSION_RELEASE_BLOCKED';
        await deps.repository.markEventNeedsReview({
          eventId: event.id,
          reason,
          diagnostics: safeVerificationDiagnostics(event.id, reason, {
            attemptId: attempt.id,
            orderId: attempt.order.id,
          }),
          now,
          attemptId: attempt.id,
          orderId: attempt.order.id,
        });
        return {
          statusCode: 200,
          body: { received: true, status: 'needs_review', reason },
        };
      }

      const authoritativeExpired = session.status === 'expired';
      const authoritativeAsyncFailure =
        event.type === 'checkout.session.async_payment_failed' &&
        session.status === 'complete' &&
        session.payment_status === 'unpaid';
      if (
        !authoritativeExpired &&
        !authoritativeAsyncFailure
      ) {
        const reason =
          event.type === 'checkout.session.expired'
            ? 'SESSION_NOT_AUTHORITATIVELY_EXPIRED'
            : 'SESSION_NOT_AUTHORITATIVELY_RELEASABLE';
        await deps.repository.markEventNeedsReview({
          eventId: event.id,
          reason,
          diagnostics: safeVerificationDiagnostics(event.id, reason, {
            attemptId: attempt.id,
            orderId: attempt.order.id,
          }),
          now,
          attemptId: attempt.id,
          orderId: attempt.order.id,
        });
        return {
          statusCode: 200,
          body: { received: true, status: 'needs_review', reason },
        };
      }

      const release = await deps.repository.releaseExpired({
        eventId: event.id,
        orderNumber: attempt.order.orderNumber,
        attemptStatus:
          event.type === 'checkout.session.async_payment_failed'
            ? 'FAILED'
            : 'EXPIRED',
        failureCode:
          event.type === 'checkout.session.async_payment_failed'
            ? 'ASYNC_PAYMENT_FAILED'
            : 'SESSION_EXPIRED',
        now,
      });

      logger.info('payment.webhook_release', {
        eventId: event.id,
        attemptId: attempt.id,
        result: release,
      });
      return {
        statusCode: 200,
        body: { received: true, status: release },
      };
    }

    await deps.repository.markEventIgnored(
      event.id,
      'UNHANDLED_EVENT_TYPE',
      now
    );
    return {
      statusCode: 200,
      body: { received: true, status: 'ignored' },
    };
  } catch (error) {
    return markRetryOrDeadLetter(deps, event.id, error, now, logger);
  }
}
