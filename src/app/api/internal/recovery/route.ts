import { NextResponse } from 'next/server';
import { consoleCheckoutLogger } from '@/lib/checkout-service';
import {
  extractBearerOrHeaderSecret,
  verifyOperationalSecret,
} from '@/lib/operational-auth';
import {
  getRequestRateLimitKey,
  operationalRateLimiter,
} from '@/lib/rate-limit';
import { createPrismaOperationalRepository } from '@/lib/operational-repository';
import { requeueDeadLetterOutbox } from '@/lib/operational-health';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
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

  const limit = operationalRateLimiter.check(
    getRequestRateLimitKey(request.headers, 'operations-recovery'),
    { limit: 10, windowMs: 60_000 }
  );
  if (!limit.allowed) {
    return NextResponse.json(
      { error: 'Rate limit exceeded' },
      {
        status: 429,
        headers: { 'Retry-After': String(limit.retryAfterSeconds) },
      }
    );
  }

  let body: { action?: unknown; id?: unknown; limit?: unknown } = {};
  try {
    const text = await request.text();
    if (text) body = JSON.parse(text);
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
