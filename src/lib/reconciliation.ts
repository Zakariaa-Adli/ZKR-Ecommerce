import type { CheckoutLogger, StripeCheckoutSession } from './checkout-types';
import {
  classifyStripeCreationFailure,
  sanitizeStripeFailure,
} from './checkout-idempotency';
import {
  expectedStripeLivemode,
  safeVerificationDiagnostics,
  verifyPaymentConfirmation,
  verifySessionAssociation,
  type StripePaymentIntentShape,
} from './payment-verification';
import type { WebhookAttemptRecord } from './payment-webhook';
import type {
  RefundRecord,
  RefundRepository,
  RefundStripeAdapter,
  VerifiedRefundShape,
} from './refund-service';
import type { ProcessOutboxResult } from './payment-outbox';

export type ReconciliationAttempt = WebhookAttemptRecord & {
  expiresAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

export type ReconciliationRepository = {
  acquireLease(input: {
    jobName: string;
    owner: string;
    now: Date;
    leaseMs: number;
  }): Promise<{ runId: string } | null>;
  finishRun(input: {
    runId: string;
    status: 'SUCCEEDED' | 'FAILED' | 'PARTIAL';
    counts: Record<string, unknown>;
    error: string | null;
    now: Date;
  }): Promise<void>;
  scanStaleAttempts(input: {
    olderThan: Date;
    limit: number;
  }): Promise<ReconciliationAttempt[]>;
  confirmPaid(input: {
    attemptId: string;
    orderId: string;
    sessionId: string;
    paymentIntentId: string;
    now: Date;
  }): Promise<'confirmed' | 'already_confirmed' | 'conflict'>;
  releaseExpired(input: {
    orderNumber: string;
    attemptStatus: 'EXPIRED' | 'FAILED';
    failureCode: string;
    now: Date;
  }): Promise<'released' | 'already_closed' | 'already_paid' | 'not_found'>;
  flagAttemptReview(input: {
    attemptId: string;
    orderId: string;
    reason: string;
    now: Date;
  }): Promise<void>;
  scanPendingRefunds(input: {
    olderThan: Date;
    limit: number;
  }): Promise<RefundRecord[]>;
  markRefundReview(input: {
    refundId: string;
    reason: string;
    now: Date;
  }): Promise<void>;
  releaseExpiredWebhookLeases(now: Date): Promise<number>;
  countWebhookSummary(now: Date): Promise<{
    deadLetter: number;
    failed: number;
    needsReview: number;
    staleProcessing: number;
  }>;
  flagLocalInconsistencies(input: {
    limit: number;
    now: Date;
  }): Promise<number>;
};

export type ReconciliationStripeAdapter = {
  retrieveSession(sessionId: string): Promise<StripeCheckoutSession>;
  retrievePaymentIntent(
    paymentIntentId: string
  ): Promise<StripePaymentIntentShape>;
};

export type ReconciliationDeps = {
  repository: ReconciliationRepository;
  stripe: ReconciliationStripeAdapter;
  refunds: {
    repository: RefundRepository;
    stripe: RefundStripeAdapter;
  };
  processOutbox: (now: Date) => Promise<ProcessOutboxResult>;
  logger?: CheckoutLogger;
  alerts?: (alert: {
    level: 'warn' | 'error';
    code: string;
    data: Record<string, unknown>;
  }) => void;
  expectedLivemode?: boolean;
  now?: () => Date;
  owner?: string;
  jobName?: string;
  leaseMs?: number;
  staleAttemptAfterMs?: number;
  staleRefundAfterMs?: number;
  limits?: { attempts?: number; refunds?: number };
};

export type ReconciliationResult = {
  skipped: boolean;
  reason?: string;
  runId?: string;
  status: 'SUCCEEDED' | 'FAILED' | 'PARTIAL' | 'SKIPPED';
  counts: {
    attemptsScanned: number;
    paidConfirmed: number;
    alreadyConfirmed: number;
    expiredReleased: number;
    attemptsAlreadyClosed: number;
    attemptsNeedsReview: number;
    attemptsPending: number;
    attemptsErrors: number;
    refundsScanned: number;
    refundsUpdated: number;
    refundsNeedsReview: number;
    refundsPending: number;
    refundsErrors: number;
    webhookLeaseExpired: number;
    webhooksDeadLetter: number;
    webhooksFailed: number;
    webhooksNeedsReview: number;
    webhooksStaleProcessing: number;
    localInconsistenciesFlagged: number;
    outbox: ProcessOutboxResult;
  };
};

const noopLogger: CheckoutLogger = {
  info() {},
  warn() {},
  error() {},
};

function errorCode(error: unknown): string {
  if (!error || typeof error !== 'object') return 'UnknownError';
  const record = error as { code?: unknown; name?: unknown };
  if (typeof record.code === 'string') return record.code;
  if (typeof record.name === 'string') return record.name;
  return 'UnknownError';
}

function clampLimit(value: number | undefined, fallback: number, max: number) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.min(max, Math.floor(value)));
}

function emptyCounts(): ReconciliationResult['counts'] {
  return {
    attemptsScanned: 0,
    paidConfirmed: 0,
    alreadyConfirmed: 0,
    expiredReleased: 0,
    attemptsAlreadyClosed: 0,
    attemptsNeedsReview: 0,
    attemptsPending: 0,
    attemptsErrors: 0,
    refundsScanned: 0,
    refundsUpdated: 0,
    refundsNeedsReview: 0,
    refundsPending: 0,
    refundsErrors: 0,
    webhookLeaseExpired: 0,
    webhooksDeadLetter: 0,
    webhooksFailed: 0,
    webhooksNeedsReview: 0,
    webhooksStaleProcessing: 0,
    localInconsistenciesFlagged: 0,
    outbox: { claimed: 0, sent: 0, failed: 0, deadLettered: 0 },
  };
}

export async function runReconciliation(
  deps: ReconciliationDeps,
  options: { now?: Date } = {}
): Promise<ReconciliationResult> {
  const logger = deps.logger ?? noopLogger;
  const clock = deps.now ?? (() => new Date());
  const now = options.now ?? clock();
  const jobName = deps.jobName ?? 'payment-reconciliation';
  const leaseMs = deps.leaseMs ?? 5 * 60 * 1000;
  const owner = deps.owner ?? `worker-${now.getTime()}`;
  const expectedLivemode = deps.expectedLivemode ?? expectedStripeLivemode();
  const attemptsLimit = clampLimit(deps.limits?.attempts, 25, 100);
  const refundsLimit = clampLimit(deps.limits?.refunds, 25, 100);
  const staleAttemptCutoff = new Date(
    now.getTime() - (deps.staleAttemptAfterMs ?? 5 * 60 * 1000)
  );
  const staleRefundCutoff = new Date(
    now.getTime() - (deps.staleRefundAfterMs ?? 10 * 60 * 1000)
  );

  const lease = await deps.repository.acquireLease({
    jobName,
    owner,
    now,
    leaseMs,
  });
  if (!lease) {
    logger.info('payment.reconciliation_skipped', { jobName });
    return {
      skipped: true,
      reason: 'ALREADY_RUNNING',
      status: 'SKIPPED',
      counts: emptyCounts(),
    };
  }

  const counts = emptyCounts();
  let runStatus: 'SUCCEEDED' | 'FAILED' | 'PARTIAL' = 'SUCCEEDED';
  let runError: string | null = null;

  try {
    // 1) Stale CREATING/OPEN attempts: verify authoritative Stripe state.
    const attempts = await deps.repository.scanStaleAttempts({
      olderThan: staleAttemptCutoff,
      limit: attemptsLimit,
    });
    counts.attemptsScanned = attempts.length;

    for (const attempt of attempts) {
      if (attempt.needsReview) {
        counts.attemptsNeedsReview += 1;
        continue;
      }

      if (!attempt.stripeSessionId) {
        await deps.repository.flagAttemptReview({
          attemptId: attempt.id,
          orderId: attempt.orderId,
          reason: 'STALE_CREATING_WITHOUT_SESSION',
          now,
        });
        counts.attemptsNeedsReview += 1;
        continue;
      }

      try {
        const session = await deps.stripe.retrieveSession(
          attempt.stripeSessionId
        );

        const association = verifySessionAssociation({
          session,
          attempt,
          expectedLivemode,
        });
        if (!association.ok) {
          await deps.repository.flagAttemptReview({
            attemptId: attempt.id,
            orderId: attempt.orderId,
            reason: `RECONCILE_${association.reason}`.slice(0, 300),
            now,
          });
          counts.attemptsNeedsReview += 1;
          continue;
        }

        if (
          session.payment_status === 'paid' &&
          session.status === 'complete'
        ) {
          const rawPi = (session as StripeCheckoutSession & {
            payment_intent?: unknown;
          }).payment_intent;
          const piId =
            typeof rawPi === 'string'
              ? rawPi
              : (rawPi as { id?: string } | null | undefined)?.id ?? null;
          const paymentIntent = piId
            ? await deps.stripe.retrievePaymentIntent(piId)
            : null;
          const verification = verifyPaymentConfirmation({
            session,
            paymentIntent,
            attempt,
            eventLivemode: session.livemode,
            expectedLivemode,
          });
          if (!verification.ok || !piId || !paymentIntent) {
            const reason = verification.ok
              ? 'PAYMENT_INTENT_ID_MISSING'
              : verification.reason;
            await deps.repository.flagAttemptReview({
              attemptId: attempt.id,
              orderId: attempt.orderId,
              reason: `RECONCILE_PAYMENT_${reason}`.slice(0, 300),
              now,
            });
            counts.attemptsNeedsReview += 1;
            continue;
          }

          const confirmed = await deps.repository.confirmPaid({
            attemptId: attempt.id,
            orderId: attempt.orderId,
            sessionId: session.id,
            paymentIntentId: piId,
            now,
          });
          if (confirmed === 'confirmed') counts.paidConfirmed += 1;
          else if (confirmed === 'already_confirmed') counts.alreadyConfirmed += 1;
          else {
            await deps.repository.flagAttemptReview({
              attemptId: attempt.id,
              orderId: attempt.orderId,
              reason: 'RECONCILE_PAYMENT_TRANSITION_CONFLICT',
              now,
            });
            counts.attemptsNeedsReview += 1;
          }
          continue;
        }

        if (
          session.status === 'expired' &&
          session.payment_status !== 'paid'
        ) {
          const release = await deps.repository.releaseExpired({
            orderNumber: attempt.order.orderNumber,
            attemptStatus: 'EXPIRED',
            failureCode: 'RECONCILED_SESSION_EXPIRED',
            now,
          });
          if (release === 'released') counts.expiredReleased += 1;
          else if (release === 'already_closed') counts.attemptsAlreadyClosed += 1;
          else if (release === 'already_paid') counts.attemptsPending += 1;
          else counts.attemptsNeedsReview += 1;
          continue;
        }

        if (session.payment_status === 'paid') {
          await deps.repository.flagAttemptReview({
            attemptId: attempt.id,
            orderId: attempt.orderId,
            reason: 'PAID_SESSION_NOT_COMPLETE',
            now,
          });
          counts.attemptsNeedsReview += 1;
          continue;
        }

        counts.attemptsPending += 1;
      } catch (error) {
        const classification = classifyStripeCreationFailure(error);
        if (
          classification.kind === 'definitive' ||
          classification.kind === 'review'
        ) {
          const safe = sanitizeStripeFailure(error);
          await deps.repository.flagAttemptReview({
            attemptId: attempt.id,
            orderId: attempt.orderId,
            reason: `RECONCILE_RETRIEVE_${classification.code}`.slice(0, 300),
            now,
          });
          counts.attemptsNeedsReview += 1;
          logger.warn('payment.reconciliation_attempt_review', {
            runId: lease.runId,
            attemptId: attempt.id,
            reason: `RECONCILE_RETRIEVE_${classification.code}`,
            errorCode: safe.code,
          });
        } else {
          counts.attemptsErrors += 1;
          logger.warn('payment.reconciliation_attempt_retry', {
            runId: lease.runId,
            attemptId: attempt.id,
            errorCode: errorCode(error),
          });
        }
      }
    }

    // 2) Pending refunds: retrieve authoritative Stripe Refund and apply the
    // same verified-event transition used by the webhook inbox.
    const pendingRefunds = await deps.repository.scanPendingRefunds({
      olderThan: staleRefundCutoff,
      limit: refundsLimit,
    });
    counts.refundsScanned = pendingRefunds.length;

    for (const refund of pendingRefunds) {
      if (!refund.stripeRefundId) {
        await deps.repository.markRefundReview({
          refundId: refund.id,
          reason: 'REFUND_CREATION_STALE_NO_STRIPE_ID',
          now,
        });
        counts.refundsNeedsReview += 1;
        continue;
      }

      try {
        const stripeRefund = await deps.refunds.stripe.retrieveRefund(
          refund.stripeRefundId
        );
        if (
          stripeRefund.livemode !== undefined &&
          stripeRefund.livemode !== null &&
          stripeRefund.livemode !== expectedLivemode
        ) {
          await deps.repository.markRefundReview({
            refundId: refund.id,
            reason: 'REFUND_LIVEMODE_MISMATCH',
            now,
          });
          counts.refundsNeedsReview += 1;
          continue;
        }
        const applied =
          await deps.refunds.repository.applyVerifiedRefund({
            eventId: `reconciliation:${lease.runId}`,
            stripeRefund,
            expectedLivemode,
            now,
          });
        if (
          applied.status === 'applied' ||
          applied.status === 'already_applied' ||
          applied.status === 'failed_recorded'
        ) {
          counts.refundsUpdated += 1;
        } else if (applied.status === 'ignored') {
          counts.refundsPending += 1;
        } else {
          await deps.repository.markRefundReview({
            refundId: refund.id,
            reason:
              applied.status === 'needs_review'
                ? applied.reason
                : 'REFUND_NOT_FOUND_LOCALLY',
            now,
          });
          counts.refundsNeedsReview += 1;
        }
      } catch (error) {
        const classification = classifyStripeCreationFailure(error);
        if (
          classification.kind === 'definitive' ||
          classification.kind === 'review'
        ) {
          await deps.repository.markRefundReview({
            refundId: refund.id,
            reason: `REFUND_RETRIEVE_${classification.code}`.slice(0, 300),
            now,
          });
          counts.refundsNeedsReview += 1;
        } else {
          counts.refundsErrors += 1;
          logger.warn('payment.reconciliation_refund_retry', {
            runId: lease.runId,
            refundId: refund.id,
            errorCode: errorCode(error),
          });
        }
      }
    }

    // 3) Stuck webhook leases and visibility counts.
    counts.webhookLeaseExpired =
      await deps.repository.releaseExpiredWebhookLeases(now);
    const webhookSummary = await deps.repository.countWebhookSummary(now);
    counts.webhooksDeadLetter = webhookSummary.deadLetter;
    counts.webhooksFailed = webhookSummary.failed;
    counts.webhooksNeedsReview = webhookSummary.needsReview;
    counts.webhooksStaleProcessing = webhookSummary.staleProcessing;

    // 4) Outbox delivery runs in bounded batches.
    counts.outbox = await deps.processOutbox(now);

    // 5) Local relational inconsistencies are flagged, never auto-corrected.
    counts.localInconsistenciesFlagged =
      await deps.repository.flagLocalInconsistencies({
        limit: 25,
        now,
      });

    if (
      counts.attemptsErrors > 0 ||
      counts.refundsErrors > 0 ||
      counts.attemptsNeedsReview > 0 ||
      counts.refundsNeedsReview > 0 ||
      counts.webhooksDeadLetter > 0 ||
      counts.outbox.deadLettered > 0
    ) {
      runStatus = 'PARTIAL';
    }

    if (
      counts.webhooksDeadLetter > 0 ||
      counts.outbox.deadLettered > 0 ||
      counts.attemptsErrors > 0 ||
      counts.refundsErrors > 0
    ) {
      deps.alerts?.({
        level: 'warn',
        code: 'PAYMENT_RECONCILIATION_ATTENTION',
        data: {
          runId: lease.runId,
          webhooksDeadLetter: counts.webhooksDeadLetter,
          outboxDeadLettered: counts.outbox.deadLettered,
          attemptsErrors: counts.attemptsErrors,
          refundsErrors: counts.refundsErrors,
        },
      });
    }
  } catch (error) {
    runStatus = 'FAILED';
    runError = `RECONCILIATION_RUN_${errorCode(error)}`.slice(0, 300);
    logger.error('payment.reconciliation_failed', {
      runId: lease.runId,
      errorCode: errorCode(error),
    });
  } finally {
    try {
      await deps.repository.finishRun({
        runId: lease.runId,
        status: runStatus,
        counts: counts as unknown as Record<string, unknown>,
        error: runError,
        now: clock(),
      });
    } catch (error) {
      logger.error('payment.reconciliation_finish_failed', {
        runId: lease.runId,
        errorCode: errorCode(error),
      });
    }
  }

  logger.info('payment.reconciliation_finished', {
    runId: lease.runId,
    status: runStatus,
    counts,
  });

  return {
    skipped: false,
    runId: lease.runId,
    status: runStatus,
    counts,
  };
}
