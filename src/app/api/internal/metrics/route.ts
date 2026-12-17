import { NextResponse } from 'next/server';
import {
  extractBearerOrHeaderSecret,
  verifyOperationalSecret,
} from '@/lib/operational-auth';
import { enforceOperationalRateLimit } from '@/lib/operational-rate-limit';
import { createPrismaOperationalRepository } from '@/lib/operational-repository';
import { buildOperationalSnapshot } from '@/lib/operational-health';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const preAuthGate = await enforceOperationalRateLimit({
    bucket: 'operations-metrics',
    phase: 'pre_auth',
    headers: request.headers,
    limit: 120,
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
    bucket: 'operations-metrics',
    phase: 'post_auth',
    headers: request.headers,
    limit: 120,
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
