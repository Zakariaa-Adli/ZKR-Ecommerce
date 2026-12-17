import { NextResponse } from 'next/server';
import { consoleCheckoutLogger } from '@/lib/checkout-service';
import { expectedStripeLivemodeWithConfig } from '@/lib/payment-verification';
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
import { enforceOperationalRateLimit } from '@/lib/operational-rate-limit';
import { readBoundedTextBody } from '@/lib/request-limits';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const RECONCILIATION_BODY_MAX_BYTES = 16 * 1024;

export async function POST(request: Request) {
  const preAuthGate = await enforceOperationalRateLimit({
    bucket: 'operations-reconciliation',
    phase: 'pre_auth',
    headers: request.headers,
    limit: 60,
    windowMs: 60_000,
  });
  if (!preAuthGate.ok) {
    return NextResponse.json(
      { error: preAuthGate.error },
      {
        status: preAuthGate.status,
        headers:
          preAuthGate.status === 429
            ? { 'Retry-After': String(preAuthGate.retryAfterSeconds) }
            : undefined,
      }
    );
  }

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

  const postAuthGate = await enforceOperationalRateLimit({
    bucket: 'operations-reconciliation',
    phase: 'post_auth',
    headers: request.headers,
    limit: 30,
    windowMs: 60_000,
  });
  if (!postAuthGate.ok) {
    return NextResponse.json(
      { error: postAuthGate.error },
      {
        status: postAuthGate.status,
        headers:
          postAuthGate.status === 429
            ? { 'Retry-After': String(postAuthGate.retryAfterSeconds) }
            : undefined,
      }
    );
  }

  const mode = expectedStripeLivemodeWithConfig();
  if (!mode.ok) {
    consoleCheckoutLogger.error('payment.reconciliation_mode_config_invalid', {
      reason: mode.reason,
    });
    return NextResponse.json(
      { error: 'Reconciliation mode configuration is invalid' },
      { status: 503 }
    );
  }

  const bodyResult = await readBoundedTextBody(request, {
    maxBytes: RECONCILIATION_BODY_MAX_BYTES,
    requireJson: true,
  });
  if (!bodyResult.ok) {
    return NextResponse.json(
      { error: bodyResult.error },
      { status: bodyResult.status }
    );
  }

  let body: { limit?: unknown } = {};
  try {
    if (bodyResult.text) {
      body = JSON.parse(bodyResult.text) as { limit?: unknown };
    }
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
      expectedLivemode: mode.expectedLivemode,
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
