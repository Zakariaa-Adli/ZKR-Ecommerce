import { NextResponse } from 'next/server';
import { consoleCheckoutLogger } from '@/lib/checkout-service';
import {
  extractBearerOrHeaderSecret,
  verifyOperationalSecret,
} from '@/lib/operational-auth';
import { enforceOperationalRateLimit } from '@/lib/operational-rate-limit';
import { createPrismaOperationalRepository } from '@/lib/operational-repository';
import { requeueDeadLetterOutbox } from '@/lib/operational-health';
import { readBoundedTextBody } from '@/lib/request-limits';

const RECOVERY_BODY_MAX_BYTES = 16 * 1024;

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  const preAuthGate = await enforceOperationalRateLimit({
    bucket: 'operations-recovery',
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

  const expectedSecret = process.env.OPERATIONS_SECRET;
  if (!expectedSecret) {
    return NextResponse.json(
      { error: 'Operational endpoint is not configured' },
      { status: 503 }
    );
  }
  const providedSecret = extractBearerOrHeaderSecret(
    request.headers,
    'x-operations-secret'
  );
  if (!verifyOperationalSecret(providedSecret, expectedSecret)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const postAuthGate = await enforceOperationalRateLimit({
    bucket: 'operations-recovery',
    phase: 'post_auth',
    headers: request.headers,
    limit: 10,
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

  const bodyResult = await readBoundedTextBody(request, {
    maxBytes: RECOVERY_BODY_MAX_BYTES,
    requireJson: true,
  });
  if (!bodyResult.ok) {
    return NextResponse.json(
      { error: bodyResult.error },
      { status: bodyResult.status }
    );
  }

  let body: { action?: unknown; id?: unknown; limit?: unknown } = {};
  try {
    if (bodyResult.text) body = JSON.parse(bodyResult.text);
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  if (body.action !== 'requeue_outbox') {
    return NextResponse.json(
      { error: 'Unsupported recovery action' },
      { status: 400 }
    );
  }

  const result = await requeueDeadLetterOutbox(
    createPrismaOperationalRepository(),
    { id: body.id, limit: body.limit, now: new Date() }
  );
  if ('error' in result) {
    return NextResponse.json({ error: result.error }, { status: 400 });
  }

  consoleCheckoutLogger.info('payment.recovery_requeue_outbox', {
    requeued: result.requeued,
  });
  return NextResponse.json({ action: 'requeue_outbox', requeued: result.requeued });
}
