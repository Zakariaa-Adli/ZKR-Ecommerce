import test from 'node:test';
import assert from 'node:assert/strict';

import { runReconciliation, type ReconciliationAttempt, type ReconciliationRepository } from '../src/lib/reconciliation';
import type { RefundRecord, RefundRepository, RefundStripeAdapter, VerifiedRefundShape } from '../src/lib/refund-service';
import {
  extractBearerOrHeaderSecret,
  verifyOperationalSecret,
} from '../src/lib/operational-auth';
import type { StripeCheckoutSession } from '../src/lib/checkout-types';
import type { StripePaymentIntentShape } from '../src/lib/payment-verification';

const NOW = new Date('2026-12-16T12:00:00.000Z');

function attemptFixture(overrides: Partial<ReconciliationAttempt> = {}): ReconciliationAttempt {
  return {
    id: 'attempt_1',
    orderId: 'order_1',
    userId: 'user_1',
    status: 'OPEN',
    stripeSessionId: 'cs_test_1',
    stripePaymentIntentId: null,
    needsReview: false,
    amountMinor: 6500,
    currency: 'USD',
    expiresAt: new Date(NOW.getTime() + 3600_000),
    createdAt: new Date(NOW.getTime() - 3600_000),
    updatedAt: new Date(NOW.getTime() - 3600_000),
    order: {
      id: 'order_1',
      orderNumber: 'ZKR-1',
      userId: 'user_1',
      status: 'PENDING',
      paymentStatus: 'PENDING',
      currency: 'USD',
      total: '65.00',
      shippingAddress: {},
      paymentMethod: 'card',
      items: [{ productId: 'p1', variantId: null, quantity: 1 }],
      needsReview: false,
      needsReviewReason: null,
      amountRefundedMinor: 0,
    },
    ...overrides,
  };
}

function sessionFixture(overrides: Partial<StripeCheckoutSession> = {}): StripeCheckoutSession {
  return {
    id: 'cs_test_1',
    url: 'https://checkout.stripe.com/c/pay/cs_test_1',
    status: 'complete',
    payment_status: 'paid',
    expires_at: Math.floor(NOW.getTime() / 1000) + 3600,
    amount_total: 6500,
    currency: 'usd',
    metadata: {
      orderId: 'ZKR-1',
      orderNumber: 'ZKR-1',
      orderDbId: 'order_1',
      attemptId: 'attempt_1',
    },
    client_reference_id: 'ZKR-1',
    payment_intent: 'pi_test_1',
    livemode: false,
    ...overrides,
  };
}

function piFixture(overrides: Partial<StripePaymentIntentShape> = {}): StripePaymentIntentShape {
  return {
    id: 'pi_test_1',
    status: 'succeeded',
    amount: 6500,
    amount_received: 6500,
    currency: 'usd',
    livemode: false,
    metadata: {
      orderId: 'ZKR-1',
      orderNumber: 'ZKR-1',
      orderDbId: 'order_1',
      attemptId: 'attempt_1',
    },
    ...overrides,
  };
}

class MemoryReconciliationRepository implements ReconciliationRepository {
  active = false;
  attempts: ReconciliationAttempt[] = [];
  confirmed: any[] = [];
  released: any[] = [];
  flaggedAttempts: any[] = [];
  pendingRefunds: RefundRecord[] = [];
  flaggedRefunds: any[] = [];
  webhookLeaseExpired = 0;
  webhookSummary = { deadLetter: 0, failed: 0, needsReview: 0, staleProcessing: 0 };
  localInconsistencies = 0;
  finished: any[] = [];
  renewCalls = 0;
  renewAllowed = true;
  finishAllowed = true;

  async acquireLease() {
    if (this.active) return null;
    this.active = true;
    return { runId: 'run_1' };
  }
  async renewLease() {
    this.renewCalls += 1;
    return this.renewAllowed;
  }
  async finishRun(input: any) {
    if (!this.finishAllowed) return false;
    this.finished.push(input);
    this.active = false;
    return true;
  }
  async scanStaleAttempts() {
    return this.attempts.filter((attempt) =>
      ['CREATING', 'OPEN'].includes(attempt.status)
    );
  }
  async confirmPaid(input: any) {
    this.confirmed.push(input);
    const attempt = this.attempts.find((entry) => entry.id === input.attemptId);
    if (attempt) {
      attempt.status = 'PAID';
      attempt.order.paymentStatus = 'PAID';
    }
    return 'confirmed' as const;
  }
  async releaseExpired(input: any) {
    this.released.push(input);
    const attempt = this.attempts.find(
      (entry) => entry.order.orderNumber === input.orderNumber
    );
    if (attempt) {
      attempt.status = 'EXPIRED';
      attempt.order.status = 'FAILED';
    }
    return 'released' as const;
  }
  async flagAttemptReview(input: any) {
    this.flaggedAttempts.push(input);
    const attempt = this.attempts.find((entry) => entry.id === input.attemptId);
    if (attempt) attempt.needsReview = true;
    return true;
  }
  async scanPendingRefunds() {
    return this.pendingRefunds.filter((refund) => refund.status === 'PENDING');
  }
  async markRefundReview(input: any) {
    this.flaggedRefunds.push(input);
    const refund = this.pendingRefunds.find((entry) => entry.id === input.refundId);
    if (refund) refund.failureReason = `NEEDS_REVIEW:${input.reason}`;
    return true;
  }
  async releaseExpiredWebhookLeases() {
    return this.webhookLeaseExpired;
  }
  async countWebhookSummary() {
    return this.webhookSummary;
  }
  async flagLocalInconsistencies() {
    return this.localInconsistencies;
  }
}

class MockReconciliationStripe {
  sessions = new Map<string, StripeCheckoutSession>();
  intents = new Map<string, StripePaymentIntentShape>();
  sessionError: any = null;
  sessionCalls = 0;

  async retrieveSession(sessionId: string) {
    this.sessionCalls += 1;
    if (this.sessionError) throw this.sessionError;
    const session = this.sessions.get(sessionId);
    if (!session) {
      const error: any = new Error('No such session');
      error.type = 'StripeInvalidRequestError';
      throw error;
    }
    return session;
  }
  async retrievePaymentIntent(id: string) {
    const intent = this.intents.get(id);
    if (!intent) {
      const error: any = new Error('No such PI');
      error.type = 'StripeInvalidRequestError';
      throw error;
    }
    return intent;
  }
}

class StubRefundRepository implements RefundRepository {
  applyCalls: any[] = [];
  async createPending(): Promise<any> {
    throw new Error('not used');
  }
  async attachStripeRefund(): Promise<any> {
    throw new Error('not used');
  }
  async markCreationUncertain() {}
  async markCreationFailed() {}
  async applyVerifiedRefund(input: any) {
    this.applyCalls.push(input);
    return { status: 'applied' as const, fullRefund: true };
  }
}

class StubRefundStripe implements RefundStripeAdapter {
  refunds = new Map<string, VerifiedRefundShape>();
  retrieveCalls: string[] = [];
  async createRefund(): Promise<VerifiedRefundShape> {
    throw new Error('must not create refunds in reconciliation');
  }
  async retrieveRefund(id: string) {
    this.retrieveCalls.push(id);
    const refund = this.refunds.get(id);
    if (!refund) {
      const error: any = new Error('No such refund');
      error.type = 'StripeInvalidRequestError';
      throw error;
    }
    return refund;
  }
  async retrieveCharge(): Promise<any> {
    throw new Error('not used');
  }
}

function outboxResult() {
  return { claimed: 1, sent: 1, failed: 0, deadLettered: 0 };
}

test('M6 reconciliation confirms a verified paid session once and releases its lease', async () => {
  const repo = new MemoryReconciliationRepository();
  repo.attempts = [attemptFixture()];
  const stripe = new MockReconciliationStripe();
  stripe.sessions.set('cs_test_1', sessionFixture());
  stripe.intents.set('pi_test_1', piFixture());
  const refundRepo = new StubRefundRepository();
  const refundStripe = new StubRefundStripe();

  const deps = {
    repository: repo,
    stripe,
    refunds: { repository: refundRepo, stripe: refundStripe },
    processOutbox: async () => outboxResult(),
    expectedLivemode: false,
    now: () => NOW,
    limits: { attempts: 10, refunds: 10 },
  };
  const first = await runReconciliation(deps);
  assert.equal(first.status, 'SUCCEEDED');
  assert.equal(first.counts.attemptsScanned, 1);
  assert.equal(first.counts.paidConfirmed, 1);
  assert.equal(repo.confirmed.length, 1);
  assert.equal(repo.released.length, 0);
  assert.equal(repo.finished.length, 1);
  assert.equal(repo.finished[0].status, 'SUCCEEDED');
  assert.equal(repo.finished[0].owner.length > 0, true);
  assert.ok(repo.renewCalls >= 2);
  assert.equal(repo.active, false);

  const second = await runReconciliation(deps);
  assert.equal(second.counts.attemptsScanned, 0);
  assert.equal(repo.confirmed.length, 1);

  repo.active = true;
  const skipped = await runReconciliation(deps);
  assert.equal(skipped.skipped, true);
  assert.equal(skipped.status, 'SKIPPED');
  assert.equal(skipped.reason, 'ALREADY_RUNNING');
});

test('M6 reconciliation releases authoritative expired sessions and flags unverified paid sessions', async () => {
  const repo = new MemoryReconciliationRepository();
  repo.attempts = [
    attemptFixture({ id: 'attempt_exp', stripeSessionId: 'cs_expired' }),
    attemptFixture({
      id: 'attempt_bad',
      stripeSessionId: 'cs_bad_amount',
      orderId: 'order_2',
      order: {
        ...attemptFixture().order,
        id: 'order_2',
        orderNumber: 'ZKR-2',
      },
    }),
    attemptFixture({
      id: 'attempt_nosession',
      stripeSessionId: null,
      status: 'CREATING',
    }),
  ];
  const stripe = new MockReconciliationStripe();
  stripe.sessions.set(
    'cs_expired',
    sessionFixture({
      id: 'cs_expired',
      status: 'expired',
      payment_status: 'unpaid',
      payment_intent: null,
      metadata: {
        orderId: 'ZKR-1',
        orderNumber: 'ZKR-1',
        orderDbId: 'order_1',
        attemptId: 'attempt_exp',
      },
    })
  );
  stripe.sessions.set(
    'cs_bad_amount',
    sessionFixture({
      id: 'cs_bad_amount',
      amount_total: 100,
      payment_intent: 'pi_test_1',
      metadata: {
        orderId: 'ZKR-2',
        orderNumber: 'ZKR-2',
        orderDbId: 'order_2',
        attemptId: 'attempt_bad',
      },
      client_reference_id: 'ZKR-2',
    })
  );
  stripe.intents.set(
    'pi_test_1',
    piFixture({ amount: 6500, amount_received: 6500 })
  );

  const result = await runReconciliation({
    repository: repo,
    stripe,
    refunds: { repository: new StubRefundRepository(), stripe: new StubRefundStripe() },
    processOutbox: async () => outboxResult(),
    expectedLivemode: false,
    now: () => NOW,
  });
  assert.equal(result.counts.expiredReleased, 1);
  assert.equal(repo.released.length, 1);
  assert.equal(repo.confirmed.length, 0);
  assert.equal(result.counts.attemptsNeedsReview, 2);
  assert.equal(repo.flaggedAttempts.length, 2);
  assert.ok(
    repo.flaggedAttempts.some((entry) =>
      String(entry.reason).includes('SESSION_AMOUNT_MISMATCH') ||
      String(entry.reason).includes('SESSION_AMOUNT')
    ) || repo.flaggedAttempts.some((entry) => entry.reason === 'STALE_CREATING_WITHOUT_SESSION')
  );
  assert.equal(result.status, 'PARTIAL');
});

test('M6 reconciliation treats transient Stripe errors as retryable and does not mutate orders', async () => {
  const repo = new MemoryReconciliationRepository();
  repo.attempts = [attemptFixture()];
  const stripe = new MockReconciliationStripe();
  const timeout: any = new Error('timeout');
  timeout.type = 'StripeConnectionError';
  stripe.sessionError = timeout;

  const result = await runReconciliation({
    repository: repo,
    stripe,
    refunds: { repository: new StubRefundRepository(), stripe: new StubRefundStripe() },
    processOutbox: async () => outboxResult(),
    expectedLivemode: false,
    now: () => NOW,
  });
  assert.equal(result.status, 'PARTIAL');
  assert.equal(result.counts.attemptsErrors, 1);
  assert.equal(result.counts.attemptsNeedsReview, 0);
  assert.equal(repo.confirmed.length, 0);
  assert.equal(repo.released.length, 0);
  assert.equal(repo.flaggedAttempts.length, 0);
  assert.equal(repo.finished[0].status, 'PARTIAL');
});

test('M6 reconciliation applies pending refunds by Stripe ID, flags missing IDs, and raises alerts for dead letters', async () => {
  const repo = new MemoryReconciliationRepository();
  repo.pendingRefunds = [
    {
      id: 'refund_1',
      orderId: 'order_1',
      orderNumber: 'ZKR-1',
      paymentAttemptId: 'attempt_1',
      paymentIntentId: 'pi_test_1',
      stripeRefundId: 're_test_1',
      stripeChargeId: 'ch_test_1',
      amountMinor: 2000,
      currency: 'USD',
      status: 'PENDING',
      idempotencyKey: 'key_1',
      reason: null,
      failureReason: null,
    },
    {
      id: 'refund_2',
      orderId: 'order_2',
      orderNumber: 'ZKR-2',
      paymentAttemptId: 'attempt_2',
      paymentIntentId: 'pi_test_2',
      stripeRefundId: null,
      stripeChargeId: null,
      amountMinor: 5000,
      currency: 'USD',
      status: 'PENDING',
      idempotencyKey: 'key_2',
      reason: null,
      failureReason: null,
    },
  ];
  repo.webhookSummary = { deadLetter: 1, failed: 0, needsReview: 0, staleProcessing: 0 };
  repo.webhookLeaseExpired = 2;
  repo.localInconsistencies = 1;

  const refundRepo = new StubRefundRepository();
  const refundStripe = new StubRefundStripe();
  refundStripe.refunds.set('re_test_1', {
    id: 're_test_1',
    status: 'succeeded',
    amount: 2000,
    currency: 'usd',
    payment_intent: 'pi_test_1',
    charge: 'ch_test_1',
    livemode: false,
  });
  const alerts: any[] = [];

  const result = await runReconciliation({
    repository: repo,
    stripe: new MockReconciliationStripe(),
    refunds: { repository: refundRepo, stripe: refundStripe },
    processOutbox: async () => outboxResult(),
    alerts: (alert) => alerts.push(alert),
    expectedLivemode: false,
    now: () => NOW,
  });

  assert.equal(result.counts.refundsScanned, 2);
  assert.equal(result.counts.refundsUpdated, 1);
  assert.equal(result.counts.refundsNeedsReview, 1);
  assert.deepEqual(refundStripe.retrieveCalls, ['re_test_1']);
  assert.equal(refundRepo.applyCalls.length, 1);
  assert.equal(refundRepo.applyCalls[0].eventId, 'reconciliation:run_1');
  assert.equal(repo.flaggedRefunds[0].refundId, 'refund_2');
  assert.equal(repo.flaggedRefunds[0].reason, 'REFUND_CREATION_STALE_NO_STRIPE_ID');
  assert.equal(result.counts.webhookLeaseExpired, 2);
  assert.equal(result.counts.webhooksDeadLetter, 1);
  assert.equal(result.counts.localInconsistenciesFlagged, 1);
  assert.equal(result.status, 'PARTIAL');
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].code, 'PAYMENT_RECONCILIATION_ATTENTION');
  assert.equal(alerts[0].data.outboxDeadLettered, 0);
});

test('M6 reconciliation stops and fences mutations when its lease is lost', async () => {
  const repo = new MemoryReconciliationRepository();
  repo.attempts = [attemptFixture()];
  repo.renewAllowed = false;
  const stripe = new MockReconciliationStripe();
  stripe.sessions.set('cs_test_1', sessionFixture());
  stripe.intents.set('pi_test_1', piFixture());

  const result = await runReconciliation({
    repository: repo,
    stripe,
    refunds: { repository: new StubRefundRepository(), stripe: new StubRefundStripe() },
    processOutbox: async () => outboxResult(),
    expectedLivemode: false,
    now: () => NOW,
  });
  assert.equal(result.status, 'FAILED');
  assert.equal(result.counts.paidConfirmed, 0);
  assert.equal(repo.confirmed.length, 0);
  assert.equal(repo.flaggedAttempts.length, 0);
  assert.equal(stripe.sessionCalls, 0);
  assert.equal(repo.finished.length, 1);
  assert.equal(repo.finished[0].status, 'FAILED');
});

test('M6 reconciliation stale finish cannot overwrite a newer lease', async () => {
  const repo = new MemoryReconciliationRepository();
  repo.finishAllowed = false;
  const result = await runReconciliation({
    repository: repo,
    stripe: new MockReconciliationStripe(),
    refunds: { repository: new StubRefundRepository(), stripe: new StubRefundStripe() },
    processOutbox: async () => outboxResult(),
    expectedLivemode: false,
    now: () => NOW,
  });
  assert.equal(result.status, 'SUCCEEDED');
  assert.equal(repo.finished.length, 0);
  assert.equal(repo.active, true);
});

test('M6 operational secret verification fails closed and supports bearer tokens', () => {
  assert.equal(verifyOperationalSecret('secret-1', 'secret-1'), true);
  assert.equal(verifyOperationalSecret('secret-2', 'secret-1'), false);
  assert.equal(verifyOperationalSecret('', 'secret-1'), false);
  assert.equal(verifyOperationalSecret(null, 'secret-1'), false);
  assert.equal(verifyOperationalSecret('secret-1', undefined), false);
  assert.equal(verifyOperationalSecret('short', 'longer-secret'), false);

  const headers = new Headers({ authorization: 'Bearer top-secret' });
  assert.equal(
    extractBearerOrHeaderSecret(headers, 'x-reconciliation-secret'),
    'top-secret'
  );
  const direct = new Headers({ 'x-reconciliation-secret': 'direct-secret' });
  assert.equal(
    extractBearerOrHeaderSecret(direct, 'x-reconciliation-secret'),
    'direct-secret'
  );
});
