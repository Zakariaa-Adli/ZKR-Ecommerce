import test from 'node:test';
import assert from 'node:assert/strict';

import {
  processStripeWebhook,
  type PaymentWebhookRepository,
  type StripeWebhookEventShape,
  type WebhookAttemptRecord,
  type WebhookEventRecord,
} from '../src/lib/payment-webhook';
import {
  processDueOutboxMessages,
  buildConfirmationEmail,
  type OutboxRecord,
  type PaymentOutboxRepository,
} from '../src/lib/payment-outbox';
import {
  verifyPaymentConfirmation,
  verifySessionAssociation,
  expectedStripeLivemode,
  expectedStripeLivemodeWithConfig,
} from '../src/lib/payment-verification';
import type { StripeCheckoutSession } from '../src/lib/checkout-types';
import type { StripePaymentIntentShape as PiShape } from '../src/lib/payment-verification';

const NOW = new Date('2026-12-16T12:00:00.000Z');

function validSession(overrides: Partial<StripeCheckoutSession> = {}): StripeCheckoutSession {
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

function validPi(overrides: Partial<PiShape> = {}): PiShape {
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

function attemptRecord(overrides: Partial<WebhookAttemptRecord> = {}): WebhookAttemptRecord {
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
    order: {
      id: 'order_1',
      orderNumber: 'ZKR-1',
      userId: 'user_1',
      status: 'PENDING',
      paymentStatus: 'PENDING',
      currency: 'USD',
      total: '65.00',
      shippingAddress: { email: 'customer@example.invalid' },
      paymentMethod: 'card',
      items: [{ productId: 'p1', variantId: null, quantity: 2 }],
      needsReview: false,
      needsReviewReason: null,
      amountRefundedMinor: 0,
      userEmail: 'customer@example.invalid',
    },
    ...overrides,
  };
}

class MemoryWebhookRepository implements PaymentWebhookRepository {
  events = new Map<string, any>();
  attempts = new Map<string, WebhookAttemptRecord>();
  orders = new Map<string, { status: string; paymentStatus: string; paymentId?: string | null }>();
  transitions: any[] = [];
  outbox: OutboxRecord[] = [];
  failClaim = false;
  maxAttemptsResult = false;

  constructor(attempt = attemptRecord()) {
    this.attempts.set(attempt.id, attempt);
    this.orders.set(attempt.orderId, {
      status: attempt.order.status,
      paymentStatus: attempt.order.paymentStatus,
    });
  }

  private eventRecord(row: any): WebhookEventRecord {
    return {
      id: row.id,
      provider: row.provider,
      eventId: row.eventId,
      type: row.type,
      eventCreatedAt: row.eventCreatedAt,
      status: row.status,
      attempts: row.attempts,
      nextAttemptAt: row.nextAttemptAt,
      leaseExpiresAt: row.leaseExpiresAt,
      lastError: row.lastError,
      processedAt: row.processedAt,
    };
  }

  async recordEvent(input: any) {
    const existing = this.events.get(input.eventId);
    if (existing) {
      return { event: this.eventRecord(existing), created: false };
    }
    const row = {
      id: `evt_row_${this.events.size + 1}`,
      ...input,
      status: 'RECEIVED',
      attempts: 0,
      nextAttemptAt: null,
      leaseExpiresAt: null,
      lastError: null,
      processedAt: null,
    };
    this.events.set(input.eventId, row);
    return { event: this.eventRecord(row), created: true };
  }

  async claimEvent(input: any) {
    if (this.failClaim) return null;
    const row = this.events.get(input.eventId);
    if (!row) return null;
    if (
      !['RECEIVED', 'FAILED', 'PROCESSING'].includes(row.status)
    ) return null;
    if (
      row.status === 'PROCESSING' &&
      (!row.leaseExpiresAt || row.leaseExpiresAt > input.now)
    ) return null;
    if (row.nextAttemptAt && row.nextAttemptAt > input.now) return null;
    row.status = 'PROCESSING';
    row.attempts += 1;
    row.leaseExpiresAt = new Date(input.now.getTime() + input.leaseMs);
    return this.eventRecord(row);
  }

  async findAttemptBySessionId(sessionId: string) {
    for (const attempt of this.attempts.values()) {
      if (attempt.stripeSessionId === sessionId) return attempt;
    }
    return null;
  }

  async findAttemptById(attemptId: string) {
    return this.attempts.get(attemptId) ?? null;
  }

  async markEventProcessed(eventId: string, now: Date) {
    const row = this.events.get(eventId);
    row.status = 'PROCESSED';
    row.processedAt = now;
    row.leaseExpiresAt = null;
    row.lastError = null;
  }

  async markEventIgnored(eventId: string, reason: string, now: Date) {
    const row = this.events.get(eventId);
    row.status = 'IGNORED';
    row.processedAt = now;
    row.leaseExpiresAt = null;
    row.lastError = reason;
  }

  async markEventNeedsReview(input: any) {
    const row = this.events.get(input.eventId);
    row.status = 'NEEDS_REVIEW';
    row.processedAt = input.now;
    row.leaseExpiresAt = null;
    row.lastError = input.reason;
    if (input.attemptId) {
      const attempt = this.attempts.get(input.attemptId);
      if (attempt) {
        attempt.needsReview = true;
        attempt.needReviewReason = input.reason;
      }
    }
    if (input.orderId) {
      const order = this.orders.get(input.orderId);
      if (order) order.status = order.status;
    }
  }

  async markEventRetry(input: any) {
    const row = this.events.get(input.eventId);
    row.leaseExpiresAt = null;
    if (row.attempts >= input.maxAttempts) {
      row.status = 'DEAD_LETTER';
      row.lastError = input.error;
      return 'DEAD_LETTER' as const;
    }
    row.status = 'FAILED';
    row.lastError = input.error;
    row.nextAttemptAt = new Date(input.now.getTime() + input.baseDelayMs);
    return 'FAILED' as const;
  }

  async confirmPaid(input: any) {
    const attempt = this.attempts.get(input.attemptId);
    const order = this.orders.get(input.orderId);
    if (!attempt || !order) return 'conflict';
    if (attempt.status === 'PAID' && order.paymentStatus === 'PAID') {
      this.events.get(input.eventId).status = 'PROCESSED';
      return 'already_confirmed';
    }
    if (order.paymentStatus !== 'PENDING') return 'conflict';
    attempt.status = 'PAID';
    attempt.stripePaymentIntentId = input.paymentIntentId;
    order.paymentStatus = 'PAID';
    order.status = 'CONFIRMED';
    order.paymentId = input.paymentIntentId;
    this.transitions.push({ action: 'PAYMENT_CONFIRMED', orderId: order && input.orderId });
    this.outbox.push({
      id: `outbox_${this.outbox.length + 1}`,
      orderId: input.orderId,
      type: 'ORDER_CONFIRMED',
      dedupeKey: `order-confirmed:${input.orderId}`,
      recipientEmail: attempt.order.userEmail ?? null,
      payload: {
        orderNumber: attempt.order.orderNumber,
        total: attempt.order.total,
        currency: attempt.order.currency,
      },
      status: 'PENDING',
      attempts: 0,
    });
    this.events.get(input.eventId).status = 'PROCESSED';
    this.events.get(input.eventId).processedAt = input.now;
    return 'confirmed';
  }

  async releaseExpired(input: any) {
    const attempt = [...this.attempts.values()].find(
      (entry) => entry.order.orderNumber === input.orderNumber
    );
    if (!attempt) return 'not_found';
    const order = this.orders.get(attempt.orderId)!;
    if (order.paymentStatus !== 'PENDING') return 'already_paid';
    if (!['PENDING'].includes(order.status)) return 'already_closed';
    order.status = 'FAILED';
    attempt.status = input.attemptStatus;
    this.events.get(input.eventId).status = 'PROCESSED';
    this.events.get(input.eventId).processedAt = input.now;
    return 'released';
  }
}

class MockWebhookStripe {
  session = validSession();
  pi = validPi();
  eventLivemode: boolean | undefined = false;
  verifyError: Error | null = null;
  retrieveSessionError: Error | null = null;

  async verifyWebhook(rawBody: string, signature: string): Promise<StripeWebhookEventShape> {
    if (this.verifyError) throw this.verifyError;
    return JSON.parse(rawBody) as StripeWebhookEventShape;
  }

  async retrieveSession(sessionId: string) {
    if (this.retrieveSessionError) throw this.retrieveSessionError;
    return { ...this.session, id: sessionId };
  }

  async retrievePaymentIntent(paymentIntentId: string) {
    return { ...this.pi, id: paymentIntentId };
  }
}

function eventPayload(
  type: string,
  id = 'evt_1',
  sessionOverrides: Record<string, unknown> = {}
) {
  return JSON.stringify({
    id,
    type,
    created: Math.floor(NOW.getTime() / 1000),
    livemode: false,
    data: {
      object: {
        id: 'cs_test_1',
        payment_status: 'paid',
        metadata: validSession().metadata,
        ...sessionOverrides,
      },
    },
  });
}

test('M3 strict verification accepts a fully matching Session and PaymentIntent', () => {
  const result = verifyPaymentConfirmation({
    session: validSession(),
    paymentIntent: validPi(),
    attempt: attemptRecord(),
    eventLivemode: false,
    expectedLivemode: false,
  });
  assert.deepEqual(result, { ok: true });
});

test('M3 strict verification rejects mode, metadata, amount, currency and state mismatches', () => {
  const base = {
    session: validSession(),
    paymentIntent: validPi(),
    attempt: attemptRecord(),
    eventLivemode: false,
    expectedLivemode: false,
  };

  assert.equal(
    verifyPaymentConfirmation({ ...base, expectedLivemode: true }).ok,
    false
  );
  assert.equal(
    verifyPaymentConfirmation({
      ...base,
      session: validSession({
        metadata: { ...validSession().metadata!, orderDbId: 'other-order' },
      }),
    }).ok,
    false
  );
  assert.equal(
    verifyPaymentConfirmation({
      ...base,
      session: validSession({ client_reference_id: null }),
    }).ok,
    false
  );
  assert.equal(
    verifyPaymentConfirmation({
      ...base,
      session: validSession({ amount_total: 100 }),
    }).ok,
    false
  );
  assert.equal(
    verifyPaymentConfirmation({
      ...base,
      paymentIntent: validPi({ status: 'processing' }),
    }).ok,
    false
  );
  assert.equal(
    verifyPaymentConfirmation({
      ...base,
      attempt: attemptRecord({
        order: { ...attemptRecord().order, paymentStatus: 'PAID' },
      }),
    }).ok,
    false
  );
});

test('M3 stored Session association rejects a different stored Session ID', () => {
  const result = verifySessionAssociation({
    session: validSession({ id: 'cs_other' }),
    attempt: attemptRecord({ stripeSessionId: 'cs_test_1' }),
    expectedLivemode: false,
  });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, 'SESSION_STORED_ID_MISMATCH');
});

test('M3 webhook confirms a verified paid Session atomically and creates one outbox row', async () => {
  const repo = new MemoryWebhookRepository();
  const stripe = new MockWebhookStripe();
  const deps = {
    repository: repo,
    stripe,
    expectedLivemode: false,
    now: () => NOW,
  };

  const first = await processStripeWebhook(deps, {
    rawBody: eventPayload('checkout.session.completed'),
    signature: 'sig_test',
  });
  assert.equal(first.statusCode, 200);
  assert.equal(first.body.status, 'confirmed');
  assert.equal(repo.attempts.get('attempt_1')?.status, 'PAID');
  assert.equal(repo.orders.get('order_1')?.paymentStatus, 'PAID');
  assert.equal(repo.transitions.length, 1);
  assert.equal(repo.outbox.length, 1);
  assert.equal(repo.outbox[0].dedupeKey, 'order-confirmed:order_1');

  const duplicate = await processStripeWebhook(deps, {
    rawBody: eventPayload('checkout.session.completed'),
    signature: 'sig_test',
  });
  assert.equal(duplicate.body.status, 'processed');
  assert.equal(repo.transitions.length, 1);
  assert.equal(repo.outbox.length, 1);
});

test('M3 webhook mismatch never marks PAID and records review without stock changes', async () => {
  const repo = new MemoryWebhookRepository();
  const stripe = new MockWebhookStripe();
  stripe.session = validSession({
    metadata: { ...validSession().metadata!, orderDbId: 'wrong_order' },
  });

  const result = await processStripeWebhook(
    { repository: repo, stripe, expectedLivemode: false, now: () => NOW },
    { rawBody: eventPayload('checkout.session.completed'), signature: 'sig' }
  );
  assert.equal(result.statusCode, 200);
  assert.equal(result.body.status, 'needs_review');
  assert.equal(repo.orders.get('order_1')?.paymentStatus, 'PENDING');
  assert.equal(repo.attempts.get('attempt_1')?.status, 'OPEN');
  assert.equal(repo.attempts.get('attempt_1')?.needsReview, true);
  assert.equal(repo.outbox.length, 0);
  assert.equal(repo.transitions.length, 0);
});

test('M3 webhook ignores unhandled events and rejects bad signatures', async () => {
  const repo = new MemoryWebhookRepository();
  const stripe = new MockWebhookStripe();
  const deps = {
    repository: repo,
    stripe,
    expectedLivemode: false,
    now: () => NOW,
  };

  const missing = await processStripeWebhook(deps, {
    rawBody: eventPayload('customer.created'),
    signature: null,
  });
  assert.equal(missing.statusCode, 400);

  const ignored = await processStripeWebhook(deps, {
    rawBody: eventPayload('customer.created', 'evt_ignored'),
    signature: 'sig',
  });
  assert.equal(ignored.body.status, 'ignored');
  assert.equal(repo.orders.get('order_1')?.paymentStatus, 'PENDING');
});

test('M3 webhook expired Session releases once and never releases a paid order', async () => {
  const repo = new MemoryWebhookRepository();
  const stripe = new MockWebhookStripe();
  stripe.session = validSession({
    status: 'expired',
    payment_status: 'unpaid',
    payment_intent: null,
  });
  const deps = {
    repository: repo,
    stripe,
    expectedLivemode: false,
    now: () => NOW,
  };

  const first = await processStripeWebhook(deps, {
    rawBody: eventPayload('checkout.session.expired', 'evt_exp_1', {
      payment_status: 'unpaid',
    }),
    signature: 'sig',
  });
  assert.equal(first.body.status, 'released');
  assert.equal(repo.orders.get('order_1')?.status, 'FAILED');
  assert.equal(repo.attempts.get('attempt_1')?.status, 'EXPIRED');

  const paidOrderRepo = new MemoryWebhookRepository();
  paidOrderRepo.orders.set('order_1', {
    status: 'CONFIRMED',
    paymentStatus: 'PAID',
  });
  const blocked = await processStripeWebhook(
    { repository: paidOrderRepo, stripe, expectedLivemode: false, now: () => NOW },
    {
      rawBody: eventPayload('checkout.session.expired', 'evt_exp_2', {
        payment_status: 'unpaid',
      }),
      signature: 'sig',
    }
  );
  assert.equal(blocked.body.status, 'already_paid');
  assert.equal(paidOrderRepo.orders.get('order_1')?.status, 'CONFIRMED');
});

test('M3 outbox sends once, retries failure and dead-letters after the limit', async () => {
  const messages: OutboxRecord[] = [
    {
      id: 'outbox_1',
      orderId: 'order_1',
      type: 'ORDER_CONFIRMED',
      dedupeKey: 'order-confirmed:order_1',
      recipientEmail: 'customer@example.invalid',
      payload: { orderNumber: 'ZKR-1', total: '65.00' },
      status: 'PROCESSING',
      attempts: 1,
      leaseToken: 'lease_1',
    },
    {
      id: 'outbox_2',
      orderId: 'order_2',
      type: 'ORDER_CONFIRMED',
      dedupeKey: 'order-confirmed:order_2',
      recipientEmail: 'customer2@example.invalid',
      payload: { orderNumber: 'ZKR-2', total: '10.00' },
      status: 'PROCESSING',
      attempts: 5,
      leaseToken: 'lease_2',
    },
  ];
  const sent: string[] = [];
  const markFailedTokens: string[] = [];
  const repo: PaymentOutboxRepository = {
    async claimDue() {
      return messages;
    },
    async markSent(id, leaseToken) {
      assert.equal(leaseToken, 'lease_1');
      sent.push(id);
      return true;
    },
    async markFailed(input) {
      markFailedTokens.push(input.leaseToken);
      return input.id === 'outbox_2' ? 'DEAD_LETTER' : 'FAILED';
    },
  };
  const result = await processDueOutboxMessages(
    repo,
    async (message) => {
      if (message.id === 'outbox_2') return { success: false, error: 'provider_down' };
      return { success: true };
    },
    NOW
  );
  assert.deepEqual(result, { claimed: 2, sent: 1, failed: 1, deadLettered: 1 });
  assert.deepEqual(sent, ['outbox_1']);
  assert.deepEqual(markFailedTokens, ['lease_2']);
  assert.deepEqual(buildConfirmationEmail(messages[0]), {
    to: 'customer@example.invalid',
    orderNumber: 'ZKR-1',
    total: 65,
  });
});

test('M3 outbox ignores stale completions after a lease was lost', async () => {
  const messages: OutboxRecord[] = [
    {
      id: 'outbox_stale_sent',
      orderId: 'order_1',
      type: 'ORDER_CONFIRMED',
      dedupeKey: 'order-confirmed:order_1',
      recipientEmail: 'customer@example.invalid',
      payload: { orderNumber: 'ZKR-1', total: '65.00' },
      status: 'PROCESSING',
      attempts: 1,
      leaseToken: 'old_lease',
    },
    {
      id: 'outbox_stale_failed',
      orderId: 'order_2',
      type: 'ORDER_CONFIRMED',
      dedupeKey: 'order-confirmed:order_2',
      recipientEmail: 'customer2@example.invalid',
      payload: { orderNumber: 'ZKR-2', total: '10.00' },
      status: 'PROCESSING',
      attempts: 1,
      leaseToken: 'old_lease',
    },
  ];
  const repo: PaymentOutboxRepository = {
    async claimDue() {
      return messages;
    },
    async markSent() {
      return false;
    },
    async markFailed() {
      return 'STALE';
    },
  };
  const result = await processDueOutboxMessages(
    repo,
    async (message) =>
      message.id === 'outbox_stale_sent'
        ? { success: true }
        : { success: false, error: 'provider_down' },
    NOW
  );
  assert.deepEqual(result, { claimed: 2, sent: 0, failed: 0, deadLettered: 0 });
});

test('M3 uncertain or open sessions are never released by webhook', async () => {
  const repo = new MemoryWebhookRepository();
  const stripe = new MockWebhookStripe();
  stripe.session = validSession({ status: 'open', payment_status: 'unpaid', payment_intent: null });
  const deps = {
    repository: repo,
    stripe,
    expectedLivemode: false,
    now: () => NOW,
  };
  const open = await processStripeWebhook(deps, {
    rawBody: eventPayload('checkout.session.expired', 'evt_open_1', {
      payment_status: 'unpaid',
    }),
    signature: 'sig',
  });
  assert.equal(open.body.status, 'needs_review');
  assert.equal(repo.orders.get('order_1')?.status, 'PENDING');
  assert.equal(repo.attempts.get('attempt_1')?.status, 'OPEN');

  const repo2 = new MemoryWebhookRepository();
  stripe.session = validSession({ status: 'complete', payment_status: 'unpaid', payment_intent: null });
  const asyncFailed = await processStripeWebhook(
    { repository: repo2, stripe, expectedLivemode: false, now: () => NOW },
    {
      rawBody: eventPayload('checkout.session.async_payment_failed', 'evt_async_1', {
        payment_status: 'unpaid',
      }),
      signature: 'sig',
    }
  );
  assert.equal(asyncFailed.body.status, 'released');
  assert.equal(repo2.orders.get('order_1')?.status, 'FAILED');

  const repo3 = new MemoryWebhookRepository();
  stripe.session = validSession({ status: 'open', payment_status: 'unpaid', payment_intent: null });
  const openAsync = await processStripeWebhook(
    { repository: repo3, stripe, expectedLivemode: false, now: () => NOW },
    {
      rawBody: eventPayload('checkout.session.async_payment_failed', 'evt_async_2', {
        payment_status: 'unpaid',
      }),
      signature: 'sig',
    }
  );
  assert.equal(openAsync.body.status, 'needs_review');
  assert.equal(repo3.orders.get('order_1')?.status, 'PENDING');
});

test('M3 explicit Stripe mode config fails closed on missing or contradictory settings', () => {
  const baseEnv: NodeJS.ProcessEnv = {
    NODE_ENV: 'development',
    STRIPE_SECRET_KEY: 'sk_test_123',
    NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY: 'pk_test_123',
    STRIPE_EXPECTED_MODE: 'test',
  };
  const ok = expectedStripeLivemodeWithConfig({ env: baseEnv });
  assert.equal(ok.ok, true);
  assert.equal(ok.expectedLivemode, false);
  assert.equal(ok.reason, undefined);

  const liveEnv: NodeJS.ProcessEnv = {
    NODE_ENV: 'development',
    STRIPE_SECRET_KEY: 'sk_live_123',
    NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY: 'pk_live_123',
    STRIPE_EXPECTED_MODE: 'live',
  };
  assert.equal(expectedStripeLivemodeWithConfig({ env: liveEnv }).expectedLivemode, true);

  assert.equal(expectedStripeLivemodeWithConfig({ env: { ...baseEnv, STRIPE_EXPECTED_MODE: undefined } }).ok, false);
  assert.equal(
    expectedStripeLivemodeWithConfig({ env: { ...baseEnv, STRIPE_EXPECTED_MODE: 'production' } }).reason,
    'STRIPE_EXPECTED_MODE_MISSING_OR_INVALID'
  );
  assert.equal(
    expectedStripeLivemodeWithConfig({ env: { ...baseEnv, STRIPE_EXPECTED_MODE: 'live', NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY: 'pk_live_123' } }).ok, false
  );
  assert.equal(
    expectedStripeLivemodeWithConfig({ env: { ...baseEnv, NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY: 'pk_live_123' } }).reason,
    'STRIPE_KEY_MODE_MISMATCH'
  );
  assert.equal(expectedStripeLivemodeWithConfig({ env: { ...baseEnv, STRIPE_SECRET_KEY: 'sk_live_123', NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY: 'pk_live_123' } }).ok, false);
  assert.equal(
    expectedStripeLivemodeWithConfig({ env: { ...baseEnv, STRIPE_SECRET_KEY: 'sk_unknown_123' } }).reason,
    'STRIPE_SECRET_KEY_MODE_UNKNOWN'
  );
  assert.equal(expectedStripeLivemodeWithConfig({ env: { ...baseEnv, STRIPE_SECRET_KEY: undefined } }).ok, false);
  assert.equal(expectedStripeLivemode('rk_live_123'), true);
  assert.equal(expectedStripeLivemode('sk_test_123'), false);
});


test('M3 livemode helper distinguishes test and live secret keys', () => {
  assert.equal(expectedStripeLivemode('sk_test_123'), false);
  assert.equal(expectedStripeLivemode('sk_live_123'), true);
  assert.equal(expectedStripeLivemode(undefined), false);
});
