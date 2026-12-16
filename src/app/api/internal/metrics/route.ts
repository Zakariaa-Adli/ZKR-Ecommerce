import { NextResponse } from 'next/server';
import {
  extractBearerOrHeaderSecret,
  verifyOperationalSecret,
} from '@/lib/operational-auth';
import {
  getRequestRateLimitKey,
  operationalRateLimiter,
} from '@/lib/rate-limit';
import { createPrismaOperationalRepository } from '@/lib/operational-repository';
import { buildOperationalSnapshot } from '@/lib/operational-health';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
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
    getRequestRateLimitKey(request.headers, 'operations-metrics'),
    { limit: 120, windowMs: 60_000 }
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

  const repository = createPrismaOperationalRepository();
  const databaseOk = await repository.ping();
  let counts = {
    attempts: {} as Record<string, number>,
    webhooks: {} as Record<string, number>,
    outbox: {} as Record<string, number>,
    refunds: {} as Record<string, number>,
    attemptsNeedsReview: 0,
    ordersNeedsReview: 0,
    ordersPaid: 0,
    refundsNeedsReview: 0,
  };
  let latestRun = null;
  if (databaseOk) {
    counts = await repository.getCounts();
    latestRun = await repository.getLatestReconciliationRun();
  }
  const snapshot = buildOperationalSnapshot({
    databaseOk,
    counts,
    latestRun,
    now: new Date(),
  });

  return NextResponse.json(
    {
      timestamp: snapshot.timestamp,
      status: snapshot.status,
      checks: snapshot.checks,
      metrics: snapshot.metrics,
    },
    { status: snapshot.status === 'unhealthy' ? 503 : 200 }
  );
}
