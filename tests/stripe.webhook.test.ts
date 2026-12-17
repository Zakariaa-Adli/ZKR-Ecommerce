import test from 'node:test';
import assert from 'node:assert/strict';
import Stripe from 'stripe';

import {
  processStripeWebhook,
  type PaymentWebhookRepository,
  type StripeWebhookEventShape,
  type WebhookAttemptRecord,
  type WebhookEventRecord,
} from '../src/lib/payment-webhook';
import type { StripeCheckoutSession } from '../src/lib/checkout-types';
import type { StripePaymentIntentShape } from '../src/lib/payment-verification';

/**
 * Offline strict Stripe webhook verification.
 *
 * No Stripe API call and no database connection are made. Stripe's local
 * webhook signing helper creates real signatures, and the adapter checks them
 * with constructEvent. Session and PaymentIntent retrieval are mocked.
 *
 * This replaces the legacy metadata-only lifecycle test. Current webhook
 * processing requires authoritative Session/PaymentIntent retrieval, strict
 * association, amount, currency, livemode and signature checks. Refund events
 * now require verified local refund records and are covered by payment-m5 and
 * payment-db tests; metadata-only refund transitions are intentionally not
 * tested here.
 */

const NOW = new Date('2026-12-16T12:00:00.000Z');
const WEBHOOK_SECRET = 'whsec_offline_strict_only';
const ATTEMPT_ID = 'attempt_offline_1';
const ORDER_ID = 'order_offline_1';
const ORDER_NUMBER = 'ZKR-OFFLINE-1';
const SESSION_ID = 'cs_test_offline_1';
const PAYMENT_INTENT_ID = 'pi_test_offline_1';
const AMOUNT_MINOR = 6500;
const CURRENCY = 'USD';

const stripeSigner = new Stripe('sk_test_offline_only');

function validSession(
  overrides: Partial<StripeCheckoutSession> = {}
): StripeCheckoutSession {
  const metadata = {
    orderId: ORDER_NUMBER,
    orderNumber: ORDER_NUMBER,
    orderDbId: ORDER_ID,
    attemptId: ATTEMPT_ID,
  };
  return {
    id: SESSION_ID,
    url: 'https://checkout.stripe.com/c/pay/cs_test_offline_1',
    status: 'complete',
    payment_status: 'paid',
    expires_at: Math.floor(NOW.getTime() / 1000) + 3600,
    amount_total: AMOUNT_MINOR,
    currency: 'usd',
    metadata,
    client_reference_id: ORDER_NUMBER,
    payment_intent: PAYMENT_INTENT_ID,
    livemode: false,
    ...overrides,
  };
}

function validPi(
  overrides: Partial<StripePaymentIntentShape> = {}
): StripePaymentIntentShape {
  return {
    id: PAYMENT_INTENT_ID,
    status: 'succeeded',
    amount: AMOUNT_MINOR,
    amount_received: AMOUNT_MINOR,
    currency: 'usd',
    livemode: false,
    metadata: {
      orderId: ORDER_NUMBER,
      orderNumber: ORDER_NUMBER,
      orderDbId: ORDER_ID,
      attemptId: ATTEMPT_ID,
    },
    ...overrides,
  };
}

function validAttempt(
  overrides: Partial<WebhookAttemptRecord> = {}
): WebhookAttemptRecord {
  return {
    id: ATTEMPT_ID,
    orderId: ORDER_ID,
    userId: 'user_offline_1',
    status: 'OPEN',
    stripeSessionId: SESSION_ID,
    stripePaymentIntentId: null,
    needsReview: false,
    amountMinor: AMOUNT_MINOR,
    currency: CURRENCY,
    order: {
      id: ORDER_ID,
      orderNumber: ORDER_NUMBER,
      userId: 'user_offline_1',
      status: 'PENDING',
      paymentStatus: 'PENDING',
      currency: CURRENCY,
      total: '65.00',
      shippingAddress: { email: 'customer@example.invalid' },
      paymentMethod: 'card',
      items: [{ productId: 'product_offline_1', variantId: null, quantity: 2 }],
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
  orders = new Map<
    string,
    {
      status: string;
      paymentStatus: string;
      paymentId?: string | null;
      needsReview?: boolean;
      needsReviewReason?: string | null;
    }
  >();
  transitions: any[] = [];
  outbox: any[] = [];

  constructor(attempt = validAttempt()) {
    this.attempts.set(attempt.id, attempt);
    this.orders.set(attempt.orderId, {
      status: attempt.order.status,
      paymentStatus: attempt.order.paymentStatus,
      paymentId: null,
      needsReview: false,
      needsReviewReason: null,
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
    const row = this.events.get(input.eventId);
    if (!row) return null;
    if (!['RECEIVED', 'FAILED', 'PROCESSING'].includes(row.status)) {
      return null;
    }
    if (row.status === 'PROCESSING' && row.leaseExpiresAt > input.now) {
      return null;
    }
    if (row.nextAttemptAt && row.nextAttemptAt > input.now) return null;
    row.status = 'PROCESSING';
    row.attempts += 1;
    row.leaseExpiresAt = new Date(input.now.getTime() + input.leaseMs);
    return this.eventRecord(row);
  }

  private syncOrderState(attempt: WebhookAttemptRecord): WebhookAttemptRecord {
    const state = this.orders.get(attempt.orderId);
    if (!state) return attempt;
    attempt.order = {
      ...attempt.order,
      status: state.status,
      paymentStatus: state.paymentStatus,
      needsReview: state.needsReview ?? false,
      needsReviewReason: state.needsReviewReason ?? null,
    };
    return attempt;
  }

  async findAttemptBySessionId(sessionId: string) {
    for (const attempt of this.attempts.values()) {
      if (attempt.stripeSessionId === sessionId) {
        return this.syncOrderState(attempt);
      }
    }
    return null;
  }

  async findAttemptById(attemptId: string) {
    const attempt = this.attempts.get(attemptId);
    return attempt ? this.syncOrderState(attempt) : null;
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
      if (order) {
        order.needsReview = true;
        order.needsReviewReason = input.reason;
      }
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
    this.transitions.push({ action: 'PAYMENT_CONFIRMED', orderId: input.orderId });
    this.outbox.push({
      id: `outbox_${this.outbox.length + 1}`,
      orderId: input.orderId,
      type: 'ORDER_CONFIRMED',
      dedupeKey: `order-confirmed:${input.orderId}`,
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
    if (order.status !== 'PENDING') return 'already_closed';
    order.status = 'FAILED';
    attempt.status = input.attemptStatus;
    this.events.get(input.eventId).status = 'PROCESSED';
    this.events.get(input.eventId).processedAt = input.now;
    return 'released';
  }
}

class MockStripeResponses {
  session: StripeCheckoutSession;
  paymentIntent: StripePaymentIntentShape;
  retrieveSessionCalls = 0;
  retrievePaymentIntentCalls = 0;

  constructor(overrides: {
    session?: Partial<StripeCheckoutSession>;
    paymentIntent?: Partial<StripePaymentIntentShape>;
  } = {}) {
    this.session = validSession(overrides.session);
    this.paymentIntent = validPi(overrides.paymentIntent);
  }

  async verifyWebhook(rawBody: string, signature: string) {
    return stripeSigner.webhooks.constructEvent(
      rawBody,
      signature,
      WEBHOOK_SECRET
    ) as unknown as StripeWebhookEventShape;
  }

  async retrieveSession(sessionId: string) {
    this.retrieveSessionCalls += 1;
    assert.equal(sessionId, SESSION_ID);
    return { ...this.session };
  }

  async retrievePaymentIntent(paymentIntentId: string) {
    this.retrievePaymentIntentCalls += 1;
    assert.equal(paymentIntentId, PAYMENT_INTENT_ID);
    return { ...this.paymentIntent };
  }
}

let eventCounter = 0;

function makeEventBody(
  type: string,
  object: Record<string, unknown>,
  options: { id?: string; livemode?: boolean } = {}
): string {
  eventCounter += 1;
  return JSON.stringify({
    id: options.id ?? `evt_offline_${eventCounter}`,
    object: 'event',
    api_version: '2024-04-10',
    created: Math.floor(NOW.getTime() / 1000),
    type,
    livemode: options.livemode ?? false,
    data: { object },
  });
}

function sign(payload: string, secret = WEBHOOK_SECRET): string {
  return stripeSigner.webhooks.generateTestHeaderString({ payload, secret });
}

async function deliver(
  repo: MemoryWebhookRepository,
  stripe: MockStripeResponses,
  type: string,
  object: Record<string, unknown>,
  options: {
    id?: string;
    livemode?: boolean;
    signatureOverride?: string | null;
    signSecret?: string;
  } = {}
) {
  const rawBody = makeEventBody(type, object, options);
  const signature =
    options.signatureOverride === undefined
      ? sign(rawBody, options.signSecret)
      : options.signatureOverride;
  return processStripeWebhook(
    {
      repository: repo,
      stripe,
      expectedLivemode: false,
      now: () => NOW,
    },
    { rawBody, signature }
  );
}

test('strict Stripe webhook rejects missing and invalid signatures before retrieval', async () => {
  const repo = new MemoryWebhookRepository();
  const stripe = new MockStripeResponses();

  const missing = await deliver(repo, stripe, 'checkout.session.completed', {
    id: SESSION_ID,
  }, { signatureOverride: null });
  assert.equal(missing.statusCode, 400);
  assert.equal(missing.body.status, 'missing_signature');

  const rawBody = makeEventBody('checkout.session.completed', { id: SESSION_ID });
  const tampered = await processStripeWebhook(
    { repository: repo, stripe, expectedLivemode: false, now: () => NOW },
    { rawBody, signature: sign(rawBody + ' ') }
  );
  assert.equal(tampered.statusCode, 400);
  assert.equal(tampered.body.status, 'invalid_signature');

  const wrongSecret = await deliver(
    repo,
    stripe,
    'checkout.session.completed',
    { id: SESSION_ID },
    { signSecret: 'whsec_wrong_secret' }
  );
  assert.equal(wrongSecret.statusCode, 400);
  assert.equal(wrongSecret.body.status, 'invalid_signature');
  assert.equal(stripe.retrieveSessionCalls, 0);
  assert.equal(stripe.retrievePaymentIntentCalls, 0);
  assert.equal(repo.orders.get(ORDER_ID)?.paymentStatus, 'PENDING');
});

test('strict Stripe webhook confirms one verified paid event and deduplicates delivery', async () => {
  const repo = new MemoryWebhookRepository();
  const stripe = new MockStripeResponses();

  const payload = makeEventBody(
    'checkout.session.completed',
    { id: SESSION_ID },
    { id: 'evt_paid_once' }
  );
  const first = await processStripeWebhook(
    { repository: repo, stripe, expectedLivemode: false, now: () => NOW },
    { rawBody: payload, signature: sign(payload) }
  );
  assert.equal(first.statusCode, 200);
  assert.equal(first.body.status, 'confirmed');
  assert.equal(repo.attempts.get(ATTEMPT_ID)?.status, 'PAID');
  assert.equal(repo.orders.get(ORDER_ID)?.paymentStatus, 'PAID');
  assert.equal(repo.orders.get(ORDER_ID)?.status, 'CONFIRMED');
  assert.equal(repo.orders.get(ORDER_ID)?.paymentId, PAYMENT_INTENT_ID);
  assert.equal(repo.transitions.length, 1);
  assert.deepEqual(repo.outbox.map((row) => row.dedupeKey), [
    `order-confirmed:${ORDER_ID}`,
  ]);

  const duplicate = await processStripeWebhook(
    { repository: repo, stripe, expectedLivemode: false, now: () => NOW },
    { rawBody: payload, signature: sign(payload) }
  );
  assert.equal(duplicate.statusCode, 200);
  assert.equal(duplicate.body.status, 'processed');
  assert.equal(repo.transitions.length, 1);
  assert.equal(repo.outbox.length, 1);
  assert.equal(stripe.retrieveSessionCalls, 1);
  assert.equal(stripe.retrievePaymentIntentCalls, 1);

  const newEvent = await deliver(repo, stripe, 'checkout.session.completed', {
    id: SESSION_ID,
  });
  assert.equal(newEvent.statusCode, 200);
  assert.equal(newEvent.body.status, 'ignored');
  assert.equal(repo.transitions.length, 1);
  assert.equal(repo.outbox.length, 1);
});

test('strict Stripe webhook rejects mode, association, amount, currency and payment-intent mismatches', async () => {
  const cases: Array<{
    name: string;
    expected: string;
    session?: Partial<StripeCheckoutSession>;
    paymentIntent?: Partial<StripePaymentIntentShape>;
    eventLivemode?: boolean;
  }> = [
    {
      name: 'event livemode mismatch',
      expected: 'EVENT_LIVEMODE_MISMATCH',
      eventLivemode: true,
    },
    {
      name: 'session livemode mismatch',
      expected: 'SESSION_LIVEMODE_MISMATCH',
      session: { livemode: true },
    },
    {
      name: 'attempt metadata mismatch',
      expected: 'SESSION_ATTEMPT_MISMATCH',
      session: {
        metadata: {
          orderId: ORDER_NUMBER,
          orderNumber: ORDER_NUMBER,
          orderDbId: ORDER_ID,
          attemptId: 'wrong_attempt',
        },
      },
    },
    {
      name: 'order DB ID mismatch',
      expected: 'SESSION_ORDER_DB_ID_MISMATCH',
      session: {
        metadata: {
          orderId: ORDER_NUMBER,
          orderNumber: ORDER_NUMBER,
          orderDbId: 'wrong_order',
          attemptId: ATTEMPT_ID,
        },
      },
    },
    {
      name: 'order reference mismatch',
      expected: 'SESSION_ORDER_REFERENCE_MISMATCH',
      session: { client_reference_id: 'ZKR-OTHER' },
    },
    {
      name: 'amount mismatch',
      expected: 'SESSION_AMOUNT_MISMATCH',
      session: { amount_total: AMOUNT_MINOR - 100 },
    },
    {
      name: 'currency mismatch',
      expected: 'SESSION_CURRENCY_MISMATCH',
      session: { currency: 'eur' },
    },
    {
      name: 'session not paid',
      expected: 'SESSION_NOT_PAID',
      session: { status: 'open', payment_status: 'unpaid' },
    },
    {
      name: 'payment intent not succeeded',
      expected: 'PAYMENT_INTENT_NOT_SUCCEEDED',
      paymentIntent: { status: 'processing' },
    },
    {
      name: 'payment intent amount mismatch',
      expected: 'PAYMENT_INTENT_AMOUNT_MISMATCH',
      paymentIntent: { amount: AMOUNT_MINOR - 100 },
    },
    {
      name: 'payment intent received amount mismatch',
      expected: 'PAYMENT_INTENT_RECEIVED_AMOUNT_MISMATCH',
      paymentIntent: { amount_received: AMOUNT_MINOR - 100 },
    },
    {
      name: 'payment intent currency mismatch',
      expected: 'PAYMENT_INTENT_CURRENCY_MISMATCH',
      paymentIntent: { currency: 'eur' },
    },
    {
      name: 'payment intent metadata mismatch',
      expected: 'PAYMENT_INTENT_ATTEMPT_MISMATCH',
      paymentIntent: {
        metadata: {
          orderId: ORDER_NUMBER,
          orderNumber: ORDER_NUMBER,
          orderDbId: ORDER_ID,
          attemptId: 'wrong_attempt',
        },
      },
    },
  ];

  for (const entry of cases) {
    const repo = new MemoryWebhookRepository();
    const stripe = new MockStripeResponses({
      session: entry.session,
      paymentIntent: entry.paymentIntent,
    });
    const result = await deliver(
      repo,
      stripe,
      'checkout.session.completed',
      { id: SESSION_ID },
      { livemode: entry.eventLivemode === true }
    );
    assert.equal(result.statusCode, 200, entry.name);
    assert.equal(result.body.status, 'needs_review', entry.name);
    assert.equal(
      result.body.reason,
      `PAYMENT_VERIFICATION_${entry.expected}`,
      entry.name
    );
    assert.equal(repo.orders.get(ORDER_ID)?.paymentStatus, 'PENDING', entry.name);
    assert.equal(repo.attempts.get(ATTEMPT_ID)?.status, 'OPEN', entry.name);
    assert.equal(repo.attempts.get(ATTEMPT_ID)?.needsReview, true, entry.name);
    assert.equal(repo.transitions.length, 0, entry.name);
    assert.equal(repo.outbox.length, 0, entry.name);
  }
});

test('strict Stripe webhook applies release rules only to authoritative session states', async () => {
  const expiredRepo = new MemoryWebhookRepository();
  const expiredStripe = new MockStripeResponses({
    session: { status: 'expired', payment_status: 'unpaid', payment_intent: null },
  });
  const expired = await deliver(
    expiredRepo,
    expiredStripe,
    'checkout.session.expired',
    { id: SESSION_ID }
  );
  assert.equal(expired.statusCode, 200);
  assert.equal(expired.body.status, 'released');
  assert.equal(expiredRepo.orders.get(ORDER_ID)?.status, 'FAILED');
  assert.equal(expiredRepo.attempts.get(ATTEMPT_ID)?.status, 'EXPIRED');

  const openRepo = new MemoryWebhookRepository();
  const openStripe = new MockStripeResponses({
    session: { status: 'open', payment_status: 'unpaid', payment_intent: null },
  });
  const open = await deliver(
    openRepo,
    openStripe,
    'checkout.session.async_payment_failed',
    { id: SESSION_ID }
  );
  assert.equal(open.body.status, 'needs_review');
  assert.equal(open.body.reason, 'SESSION_NOT_AUTHORITATIVELY_RELEASABLE');
  assert.equal(openRepo.orders.get(ORDER_ID)?.status, 'PENDING');

  const completeRepo = new MemoryWebhookRepository();
  const completeStripe = new MockStripeResponses({
    session: { status: 'complete', payment_status: 'unpaid', payment_intent: null },
  });
  const complete = await deliver(
    completeRepo,
    completeStripe,
    'checkout.session.async_payment_failed',
    { id: SESSION_ID }
  );
  assert.equal(complete.body.status, 'released');
  assert.equal(completeRepo.orders.get(ORDER_ID)?.status, 'FAILED');
  assert.equal(completeRepo.attempts.get(ATTEMPT_ID)?.status, 'FAILED');

  const paidRepo = new MemoryWebhookRepository();
  const paidStripe = new MockStripeResponses();
  const paid = await deliver(paidRepo, paidStripe, 'checkout.session.expired', {
    id: SESSION_ID,
  });
  assert.equal(paid.body.status, 'needs_review');
  assert.equal(paid.body.reason, 'PAID_SESSION_RELEASE_BLOCKED');
  assert.equal(paidRepo.orders.get(ORDER_ID)?.status, 'PENDING');
});

test('strict Stripe webhook ignores unhandled and unconfigured refund events', async () => {
  const repo = new MemoryWebhookRepository();
  const stripe = new MockStripeResponses();

  const unhandled = await deliver(repo, stripe, 'customer.created', {
    id: 'cus_offline',
  });
  assert.equal(unhandled.statusCode, 200);
  assert.equal(unhandled.body.status, 'ignored');
  assert.equal(repo.orders.get(ORDER_ID)?.status, 'PENDING');

  const paid = await deliver(repo, stripe, 'checkout.session.completed', {
    id: SESSION_ID,
  });
  assert.equal(paid.body.status, 'confirmed');

  const refund = await deliver(repo, stripe, 'charge.refunded', {
    id: 'ch_offline',
    payment_intent: PAYMENT_INTENT_ID,
    amount: AMOUNT_MINOR,
    amount_refunded: AMOUNT_MINOR,
    refunded: true,
  });
  assert.equal(refund.statusCode, 200);
  assert.equal(refund.body.status, 'ignored');
  assert.equal(repo.orders.get(ORDER_ID)?.paymentStatus, 'PAID');
  assert.equal(repo.orders.get(ORDER_ID)?.status, 'CONFIRMED');
});
