import { NextResponse } from 'next/server';
import { consoleCheckoutLogger } from '@/lib/checkout-service';
import { expectedStripeLivemode } from '@/lib/payment-verification';
import { stripePaymentWebhookAdapter, stripeRefundAdapter } from '@/lib/stripe';
import { createPrismaReconciliationRepository } from '@/lib/reconciliation-repository';
import { createPrismaRefundRepository } from '@/lib/refund-repository';
import { runReconciliation } from '@/lib/reconciliation';
import {
  extractBearerOrHeaderSecret,
  verifyOperationalSecret,
} from '@/lib/operational-auth';
import { createPrismaOutboxRepository, sendOutboxMessage } from '@/lib/payment-outbox-repository';
import { processDueOutboxMessages } from '@/lib/payment-outbox';
import {
  getRequestRateLimitKey,
  operationalRateLimiter,
} from '@/lib/rate-limit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  const expectedSecret = process.env.RECONCILIATION_SECRET;
  if (!expectedSecret) {
    return NextResponse.json(
      { error: 'Reconciliation endpoint is not configured' },
      { status: 503 }
    );
  }

  const providedSecret = extractBearerOrHeaderSecret(
    request.headers,
    'x-reconciliation-secret'
  );
  if (!verifyOperationalSecret(providedSecret, expectedSecret)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const rateLimit = operationalRateLimiter.check(
    getRequestRateLimitKey(request.headers, 'operations-reconciliation'),
    { limit: 30, windowMs: 60_000 }
  );
  if (!rateLimit.allowed) {
    return NextResponse.json(
      { error: 'Rate limit exceeded' },
      {
        status: 429,
        headers: { 'Retry-After': String(rateLimit.retryAfterSeconds) },
      }
    );
  }

  let body: { limit?: unknown } = {};
  try {
    const text = await request.text();
    if (text) body = JSON.parse(text) as { limit?: unknown };
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const requestedLimit =
    typeof body.limit === 'number' && Number.isFinite(body.limit)
      ? Math.max(1, Math.min(100, Math.floor(body.limit)))
      : 25;

  try {
    const result = await runReconciliation({
      repository: createPrismaReconciliationRepository(),
      stripe: {
        retrieveSession: stripePaymentWebhookAdapter.retrieveSession,
        retrievePaymentIntent:
          stripePaymentWebhookAdapter.retrievePaymentIntent,
      },
      refunds: {
        repository: createPrismaRefundRepository(),
        stripe: stripeRefundAdapter,
      },
      processOutbox: (now) =>
        processDueOutboxMessages(
          createPrismaOutboxRepository(),
          sendOutboxMessage,
          now,
          { limit: 25, logger: consoleCheckoutLogger }
        ),
      logger: consoleCheckoutLogger,
      expectedLivemode: expectedStripeLivemode(),
      limits: { attempts: requestedLimit, refunds: requestedLimit },
      alerts: (alert) => {
        consoleCheckoutLogger.warn('payment.reconciliation_alert', alert);
      },
    });

    return NextResponse.json(
      {
        skipped: result.skipped,
        reason: result.reason,
        runId: result.runId,
        status: result.status,
        counts: result.counts,
      },
      { status: result.status === 'FAILED' ? 500 : 200 }
    );
  } catch (error: any) {
    consoleCheckoutLogger.error('payment.reconciliation_endpoint_error', {
      errorName: typeof error?.name === 'string' ? error.name : 'UnknownError',
    });
    return NextResponse.json(
      { error: 'Reconciliation run failed' },
      { status: 500 }
    );
  }
}
