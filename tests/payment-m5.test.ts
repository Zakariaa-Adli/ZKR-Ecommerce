import test from 'node:test';
import assert from 'node:assert/strict';

import {
  decideRefundAttachment,
  moneyToMinorUnits,
  validateRefundAmount,
} from '../src/lib/refund-policy';
import {
  executeAdminRefund,
  parseAdminRefundInput,
} from '../src/lib/admin-refund';
import { hasPermission } from '../src/lib/permissions';
import {
  processVerifiedRefundEvent,
  requestRefund,
  type RefundRepository,
  type RefundStripeAdapter,
  type VerifiedRefundShape,
} from '../src/lib/refund-service';
import { processStripeWebhook } from '../src/lib/payment-webhook';

const NOW = new Date('2026-12-16T12:00:00.000Z');

type MemoryOrder = {
  id: string;
  orderNumber: string;
  paymentStatus: string;
  total: string;
  currency: string;
  paymentId: string;
  amountRefundedMinor: number;
  status: string;
};

type MemoryRefund = {
  id: string;
  orderId: string;
  orderNumber: string;
  paymentAttemptId: string | null;
  paymentIntentId: string;
  stripeRefundId: string | null;
  stripeChargeId: string | null;
  amountMinor: number;
  currency: string;
  status: 'PENDING' | 'SUCCEEDED' | 'FAILED' | 'CANCELED';
  idempotencyKey: string | null;
  reason: string | null;
  failureReason: string | null;
};

class MemoryRefundRepository implements RefundRepository {
  order: MemoryOrder = {
    id: 'order_1',
    orderNumber: 'ZKR-1',
    paymentStatus: 'PAID',
    total: '65.00',
    currency: 'USD',
    paymentId: 'pi_test_1',
    amountRefundedMinor: 0,
    status: 'CONFIRMED',
  };
  refunds = new Map<string, MemoryRefund>();
  transitions: any[] = [];
  outbox: any[] = [];
  nextId = 1;

  async createPending(input: any) {
    const existing = [...this.refunds.values()].find(
      (refund) => refund.idempotencyKey === input.idempotencyKey
    );
    if (existing) {
      if (
        existing.orderNumber !== input.orderNumber ||
        existing.amountMinor !== input.amountMinor
      ) {
        return {
          ok: false as const,
          code: 'IDEMPOTENCY_CONFLICT' as const,
          message: 'Idempotency conflict',
        };
      }
      return {
        ok: true as const,
        refund: existing,
        existing: true,
        needsStripeCall: existing.status === 'PENDING' && !existing.stripeRefundId,
      };
    }
    if (input.orderNumber !== this.order.orderNumber) {
      return {
        ok: false as const,
        code: 'ORDER_NOT_FOUND' as const,
        message: 'Order not found',
      };
    }
    if (
      input.currency &&
      input.currency.toUpperCase() !== this.order.currency
    ) {
      return {
        ok: false as const,
        code: 'CURRENCY_MISMATCH' as const,
        message: 'Currency mismatch',
      };
    }
    const pendingMinor = [...this.refunds.values()]
      .filter((refund) => refund.status === 'PENDING')
      .reduce((sum, refund) => sum + refund.amountMinor, 0);
    const decision = validateRefundAmount(
      this.order,
      pendingMinor,
      input.amountMinor
    );
    if (!decision.ok) {
      return {
        ok: false as const,
        code:
          decision.reason === 'ORDER_NOT_REFUNDABLE'
            ? ('ORDER_NOT_REFUNDABLE' as const)
            : decision.reason === 'EXCEEDS_REMAINING'
              ? ('EXCEEDS_REMAINING' as const)
              : ('INVALID_AMOUNT' as const),
        message: decision.reason,
      };
    }
    const refund: MemoryRefund = {
      id: `refund_${this.nextId++}`,
      orderId: this.order.id,
      orderNumber: this.order.orderNumber,
      paymentAttemptId: 'attempt_1',
      paymentIntentId: this.order.paymentId,
      stripeRefundId: null,
      stripeChargeId: null,
      amountMinor: input.amountMinor,
      currency: this.order.currency,
      status: 'PENDING',
      idempotencyKey: input.idempotencyKey,
      reason: input.reason,
      failureReason: null,
    };
    this.refunds.set(refund.id, refund);
    this.transitions.push({
      action: 'REFUND_REQUESTED',
      actorUserId: input.actorUserId,
      amountMinor: refund.amountMinor,
    });
    return { ok: true as const, refund, existing: false, needsStripeCall: true };
  }

  async attachStripeRefund(input: any) {
    const refund = this.refunds.get(input.refundId)!;
    refund.stripeRefundId = input.stripeRefundId;
    refund.stripeChargeId = input.stripeChargeId;
    if (input.stripeStatus === 'failed') refund.status = 'FAILED';
    else if (input.stripeStatus === 'canceled') refund.status = 'CANCELED';
    return refund;
  }

  async markCreationUncertain(input: any) {
    const refund = this.refunds.get(input.refundId)!;
    refund.failureReason = input.failureReason;
  }

  async markCreationFailed(input: any) {
    const refund = this.refunds.get(input.refundId)!;
    refund.status = 'FAILED';
    refund.failureReason = input.failureReason;
  }

  async applyVerifiedRefund(input: any) {
    const stripeRefund: VerifiedRefundShape = input.stripeRefund;
    if (stripeRefund.livemode !== input.expectedLivemode) {
      return { status: 'needs_review' as const, reason: 'REFUND_LIVEMODE_MISMATCH' };
    }
    const refund = [...this.refunds.values()].find(
      (entry) => entry.stripeRefundId === stripeRefund.id
    );
    if (!refund) {
      return {
        status: 'needs_review' as const,
        reason: 'REFUND_NOT_FOUND_LOCALLY',
      };
    }
    if (
      refund.amountMinor !== stripeRefund.amount ||
      refund.currency !== stripeRefund.currency.toUpperCase() ||
      refund.paymentIntentId !== stripeRefund.payment_intent
    ) {
      return {
        status: 'needs_review' as const,
        reason: 'REFUND_VERIFICATION_MISMATCH',
        refundId: refund.id,
        orderId: refund.orderId,
      };
    }
    if (stripeRefund.status === 'pending') {
      return { status: 'ignored' as const, reason: 'STRIPE_REFUND_STILL_PENDING' };
    }
    if (stripeRefund.status === 'failed' || stripeRefund.status === 'canceled') {
      const mapped = stripeRefund.status === 'failed' ? 'FAILED' : 'CANCELED';
      if (refund.status === 'SUCCEEDED') {
        return { status: 'needs_review' as const, reason: 'REFUND_STATE_DOWNGRADE_BLOCKED' };
      }
      if (refund.status === mapped) {
        return { status: 'ignored' as const, reason: 'REFUND_FAILURE_ALREADY_RECORDED' };
      }
      refund.status = mapped;
      this.transitions.push({ action: mapped === 'FAILED' ? 'REFUND_FAILED' : 'REFUND_CANCELED' });
      return { status: 'failed_recorded' as const };
    }
    if (refund.status === 'SUCCEEDED') {
      return {
        status: 'already_applied' as const,
        fullRefund: this.order.paymentStatus === 'REFUNDED',
      };
    }
    refund.status = 'SUCCEEDED';
    this.order.amountRefundedMinor += refund.amountMinor;
    const totalMinor = moneyToMinorUnits(this.order.total)!;
    const fullRefund = this.order.amountRefundedMinor === totalMinor;
    this.order.paymentStatus = fullRefund ? 'REFUNDED' : 'PARTIALLY_REFUNDED';
    if (fullRefund) this.order.status = 'REFUNDED';
    this.transitions.push({
      action: fullRefund ? 'REFUND_SUCCEEDED_FULL' : 'REFUND_SUCCEEDED_PARTIAL',
      amountMinor: refund.amountMinor,
    });
    this.outbox.push({
      orderId: this.order.id,
      type: `REFUND_SUCCEEDED_${refund.id}`,
      dedupeKey: `refund-succeeded:${refund.id}`,
    });
    return { status: 'applied' as const, fullRefund };
  }
}

class MockRefundStripe implements RefundStripeAdapter {
  created: any[] = [];
  createError: any = null;
  createStatus = 'pending';
  refunds = new Map<string, VerifiedRefundShape>();
  charges = new Map<string, any>();

  async createRefund(input: any) {
    this.created.push(input);
    if (this.createError) throw this.createError;
    const refund: VerifiedRefundShape = {
      id: `re_test_${this.created.length}`,
      status: this.createStatus,
      amount: input.amountMinor,
      currency: input.currency,
      payment_intent: input.paymentIntentId,
      charge: 'ch_test_1',
      livemode: false,
      metadata: input.metadata,
    };
    this.refunds.set(refund.id, refund);
    return refund;
  }

  async retrieveRefund(refundId: string) {
    const refund = this.refunds.get(refundId);
    if (!refund) {
      const error: any = new Error('No such refund');
      error.type = 'StripeInvalidRequestError';
      throw error;
    }
    return refund;
  }

  async retrieveCharge(chargeId: string) {
    return this.charges.get(chargeId);
  }
}

async function createPendingRefundFixture(repo: MemoryRefundRepository, stripe: MockRefundStripe, amountMinor = 6500, key = 'key_1') {
  const result = await requestRefund(repo, stripe, {
    orderNumber: 'ZKR-1',
    amountMinor,
    idempotencyKey: key,
    actorUserId: 'admin_1',
    actorRole: 'ADMIN',
    reason: 'customer_request',
    now: NOW,
  });
  assert.equal(result.ok, true);
  if (!result.ok) throw new Error('refund setup failed');
  const stripeRefund = stripe.refunds.get(result.refund.stripeRefundId!)!;
  return { result, stripeRefund };
}

test('M5 money conversion and refund amount policy use exact integer minor units', () => {
  assert.equal(moneyToMinorUnits('65.00'), 6500);
  assert.equal(moneyToMinorUnits('0.1'), 10);
  assert.equal(moneyToMinorUnits('19.999'), null);
  assert.equal(moneyToMinorUnits('-1.00'), null);

  const order = {
    paymentStatus: 'PAID',
    total: '65.00',
    amountRefundedMinor: 0,
  };
  assert.deepEqual(validateRefundAmount(order, 0, 2000), {
    ok: true,
    remainingMinor: 4500,
    isFullRefund: false,
  });
  assert.deepEqual(validateRefundAmount(order, 0, 6500), {
    ok: true,
    remainingMinor: 0,
    isFullRefund: true,
  });
  assert.equal(validateRefundAmount(order, 0, 6501).ok, false);
  assert.equal(validateRefundAmount(order, 0, 12.5).ok, false);
  assert.equal(validateRefundAmount(order, 500, 6100).ok, false);
  assert.equal(
    validateRefundAmount({ ...order, paymentStatus: 'PENDING' }, 0, 100).ok,
    false
  );
});

test('M5 requestRefund is idempotent and rejects conflicting reuse', async () => {
  const repo = new MemoryRefundRepository();
  const stripe = new MockRefundStripe();
  const first = await requestRefund(repo, stripe, {
    orderNumber: 'ZKR-1',
    amountMinor: 2000,
    idempotencyKey: 'refund-key-1',
    actorUserId: 'admin_1',
    actorRole: 'ADMIN',
    now: NOW,
  });
  assert.equal(first.ok, true);
  if (!first.ok) return;
  assert.equal(first.refund.status, 'PENDING');
  assert.equal(stripe.created.length, 1);
  assert.equal(stripe.created[0].amountMinor, 2000);
  assert.equal(stripe.created[0].currency, 'usd');
  assert.equal(stripe.created[0].metadata.orderDbId, 'order_1');

  const retry = await requestRefund(repo, stripe, {
    orderNumber: 'ZKR-1',
    amountMinor: 2000,
    idempotencyKey: 'refund-key-1',
    actorUserId: 'admin_1',
    actorRole: 'ADMIN',
    now: NOW,
  });
  assert.equal(retry.ok, true);
  assert.equal(stripe.created.length, 1);

  const conflict = await requestRefund(repo, stripe, {
    orderNumber: 'ZKR-1',
    amountMinor: 2500,
    idempotencyKey: 'refund-key-1',
    actorUserId: 'admin_1',
    actorRole: 'ADMIN',
    now: NOW,
  });
  assert.equal(conflict.ok, false);
  if (!conflict.ok) assert.equal(conflict.code, 'IDEMPOTENCY_CONFLICT');
  assert.equal(stripe.created.length, 1);
});

test('M5 Stripe creation failure distinguishes definitive and uncertain outcomes', async () => {
  const definitiveRepo = new MemoryRefundRepository();
  const definitiveStripe = new MockRefundStripe();
  const definitiveError: any = new Error('Invalid amount');
  definitiveError.type = 'StripeInvalidRequestError';
  definitiveStripe.createError = definitiveError;
  const failed = await requestRefund(definitiveRepo, definitiveStripe, {
    orderNumber: 'ZKR-1',
    amountMinor: 1000,
    idempotencyKey: 'refund-definitive',
    actorUserId: 'admin_1',
    actorRole: 'ADMIN',
    now: NOW,
  });
  assert.equal(failed.ok, false);
  if (!failed.ok) assert.equal(failed.code, 'STRIPE_REFUND_FAILED');
  assert.equal([...definitiveRepo.refunds.values()][0].status, 'FAILED');

  const uncertainRepo = new MemoryRefundRepository();
  const uncertainStripe = new MockRefundStripe();
  const timeout: any = new Error('timeout');
  timeout.type = 'StripeConnectionError';
  uncertainStripe.createError = timeout;
  const uncertain = await requestRefund(uncertainRepo, uncertainStripe, {
    orderNumber: 'ZKR-1',
    amountMinor: 1000,
    idempotencyKey: 'refund-uncertain',
    actorUserId: 'admin_1',
    actorRole: 'ADMIN',
    now: NOW,
  });
  assert.equal(uncertain.ok, false);
  if (!uncertain.ok) assert.equal(uncertain.code, 'STRIPE_REFUND_UNCERTAIN');
  const stored = [...uncertainRepo.refunds.values()][0];
  assert.equal(stored.status, 'PENDING');
  assert.match(stored.failureReason ?? '', /STRIPE_REFUND_UNCERTAIN/);
});

test('M5 verified partial then full refund events update order state exactly once', async () => {
  const repo = new MemoryRefundRepository();
  const stripe = new MockRefundStripe();

  const first = await createPendingRefundFixture(repo, stripe, 2000, 'partial-1');
  const deps = { repository: repo, stripe, expectedLivemode: false };

  const partialEvent = {
    id: 'evt_refund_1',
    type: 'refund.updated',
    created: 1,
    livemode: false,
    data: { object: { id: first.stripeRefund.id } },
  };
  first.stripeRefund.status = 'succeeded';
  const partial = await processVerifiedRefundEvent(deps, partialEvent, NOW);
  assert.equal(partial.status, 'processed');
  assert.equal(repo.order.paymentStatus, 'PARTIALLY_REFUNDED');
  assert.equal(repo.order.amountRefundedMinor, 2000);
  assert.equal(repo.order.status, 'CONFIRMED');

  const duplicate = await processVerifiedRefundEvent(deps, partialEvent, NOW);
  assert.equal(duplicate.status, 'already_processed');
  assert.equal(repo.order.amountRefundedMinor, 2000);
  assert.equal(repo.outbox.length, 1);

  const second = await createPendingRefundFixture(repo, stripe, 4500, 'final-1');
  second.stripeRefund.status = 'succeeded';
  const full = await processVerifiedRefundEvent(
    deps,
    {
      id: 'evt_refund_2',
      type: 'refund.updated',
      created: 2,
      livemode: false,
      data: { object: { id: second.stripeRefund.id } },
    },
    NOW
  );
  assert.equal(full.status, 'processed');
  assert.equal(repo.order.paymentStatus, 'REFUNDED');
  assert.equal(repo.order.status, 'REFUNDED');
  assert.equal(repo.order.amountRefundedMinor, 6500);
  assert.deepEqual(
    repo.transitions.filter((entry) => entry.action.startsWith('REFUND_SUCCEEDED')).map((entry) => entry.action),
    ['REFUND_SUCCEEDED_PARTIAL', 'REFUND_SUCCEEDED_FULL']
  );
  assert.equal(repo.outbox.length, 2);
});

test('M5 refund events reject mismatches, livemode errors and unknown refunds without changing order', async () => {
  const repo = new MemoryRefundRepository();
  const stripe = new MockRefundStripe();
  const { stripeRefund } = await createPendingRefundFixture(repo, stripe, 2000, 'mismatch-1');
  stripeRefund.status = 'succeeded';
  const deps = { repository: repo, stripe, expectedLivemode: false };

  const wrongAmount = await processVerifiedRefundEvent(
    deps,
    {
      id: 'evt_wrong_amount',
      type: 'refund.updated',
      created: 1,
      livemode: false,
      data: { object: { id: stripeRefund.id } },
    },
    NOW
  );
  assert.equal(wrongAmount.status, 'processed');
  assert.equal(repo.order.amountRefundedMinor, 2000);

  const secondRepo = new MemoryRefundRepository();
  const secondStripe = new MockRefundStripe();
  const second = await createPendingRefundFixture(secondRepo, secondStripe, 6500, 'mismatch-2');
  second.stripeRefund.status = 'succeeded';
  second.stripeRefund.amount = 1000;
  const mismatch = await processVerifiedRefundEvent(
    { repository: secondRepo, stripe: secondStripe, expectedLivemode: false },
    {
      id: 'evt_mismatch',
      type: 'refund.updated',
      created: 1,
      livemode: false,
      data: { object: { id: second.stripeRefund.id } },
    },
    NOW
  );
  assert.equal(mismatch.status, 'needs_review');
  assert.equal(secondRepo.order.amountRefundedMinor, 0);
  assert.equal(secondRepo.order.paymentStatus, 'PAID');

  const liveMismatch = await processVerifiedRefundEvent(
    { repository: secondRepo, stripe: secondStripe, expectedLivemode: true },
    {
      id: 'evt_live',
      type: 'refund.updated',
      created: 1,
      livemode: false,
      data: { object: { id: second.stripeRefund.id } },
    },
    NOW
  );
  assert.equal(liveMismatch.status, 'needs_review');

  secondStripe.refunds.set('re_unknown', {
    ...second.stripeRefund,
    id: 're_unknown',
  });
  const unknown = await processVerifiedRefundEvent(
    { repository: secondRepo, stripe: secondStripe, expectedLivemode: false },
    {
      id: 'evt_unknown',
      type: 'refund.updated',
      created: 1,
      livemode: false,
      data: { object: { id: 're_unknown' } },
    },
    NOW
  );
  assert.equal(unknown.status, 'needs_review');
  assert.equal(secondRepo.order.paymentStatus, 'PAID');
  assert.equal(secondRepo.order.amountRefundedMinor, 0);
});

test('M5 charge.refunded verifies stored refunds and does not downgrade succeeded refunds', async () => {
  const repo = new MemoryRefundRepository();
  const stripe = new MockRefundStripe();
  const { stripeRefund } = await createPendingRefundFixture(repo, stripe, 6500, 'charge-1');
  stripeRefund.status = 'succeeded';
  stripe.charges.set('ch_test_1', {
    id: 'ch_test_1',
    livemode: false,
    payment_intent: 'pi_test_1',
    amount: 6500,
    amount_refunded: 6500,
    currency: 'usd',
    refunded: true,
    refundIds: [stripeRefund.id],
  });

  const result = await processVerifiedRefundEvent(
    { repository: repo, stripe, expectedLivemode: false },
    {
      id: 'evt_charge_refunded',
      type: 'charge.refunded',
      created: 1,
      livemode: false,
      data: { object: { id: 'ch_test_1' } },
    },
    NOW
  );
  assert.equal(result.status, 'processed');
  assert.equal(repo.order.paymentStatus, 'REFUNDED');

  stripeRefund.status = 'failed';
  const downgrade = await processVerifiedRefundEvent(
    { repository: repo, stripe, expectedLivemode: false },
    {
      id: 'evt_charge_refunded_2',
      type: 'charge.refunded',
      created: 2,
      livemode: false,
      data: { object: { id: 'ch_test_1' } },
    },
    NOW
  );
  assert.equal(downgrade.status, 'needs_review');
  assert.equal(downgrade.status === 'needs_review' && downgrade.reason, 'REFUND_STATE_DOWNGRADE_BLOCKED');
  assert.equal(repo.order.paymentStatus, 'REFUNDED');
});

test('M5 refund attachment decisions are monotonic and reject conflicting Stripe IDs', () => {
  assert.deepEqual(
    decideRefundAttachment(
      { status: 'SUCCEEDED', stripeRefundId: 're_1' },
      { stripeRefundId: 're_1', stripeStatus: 'pending' }
    ),
    { kind: 'keep', reason: 'REFUND_STATE_ALREADY_TERMINAL' }
  );
  assert.deepEqual(
    decideRefundAttachment(
      { status: 'FAILED', stripeRefundId: 're_1' },
      { stripeRefundId: 're_1', stripeStatus: 'pending' }
    ),
    { kind: 'keep', reason: 'REFUND_STATE_ALREADY_TERMINAL' }
  );
  assert.deepEqual(
    decideRefundAttachment(
      { status: 'PENDING', stripeRefundId: 're_1' },
      { stripeRefundId: 're_2', stripeStatus: 'pending' }
    ),
    { kind: 'conflict', reason: 'REFUND_STRIPE_ID_CONFLICT' }
  );
  assert.deepEqual(
    decideRefundAttachment(
      { status: 'PENDING', stripeRefundId: null },
      { stripeRefundId: 're_3', stripeStatus: 'failed' }
    ),
    {
      kind: 'attach',
      status: 'FAILED',
      failureReason: 'STRIPE_REFUND_FAILED',
    }
  );
});

test('M5 admin refund entrypoint enforces authorization before Stripe and validates input', async () => {
  assert.equal(hasPermission('CUSTOMER', 'refunds:write'), false);
  assert.equal(hasPermission('EMPLOYEE', 'refunds:write'), false);
  assert.equal(hasPermission('MANAGER', 'refunds:write'), true);
  assert.equal(hasPermission('ADMIN', 'refunds:write'), true);
  assert.equal(hasPermission('SUPER_ADMIN', 'refunds:write'), true);

  const repo = new MemoryRefundRepository();
  const stripe = new MockRefundStripe();
  let authorizeCalls = 0;
  await assert.rejects(
    executeAdminRefund(
      {
        authorize: async () => {
          authorizeCalls += 1;
          throw new Error('FORBIDDEN');
        },
        repository: repo,
        stripe,
        now: () => NOW,
      },
      {
        orderNumber: 'ZKR-1',
        amountMinor: 2000,
        idempotencyKey: 'admin-denied',
      }
    ),
    /FORBIDDEN/
  );
  assert.equal(authorizeCalls, 1);
  assert.equal(stripe.created.length, 0);
  assert.equal(repo.transitions.length, 0);

  const invalid = await executeAdminRefund(
    {
      authorize: async () => ({ id: 'admin_server', role: 'ADMIN' }),
      repository: repo,
      stripe,
      now: () => NOW,
    },
    {
      orderNumber: 'ZKR-1',
      amountMinor: 0,
      idempotencyKey: 'admin-invalid',
      actorUserId: 'spoofed',
    }
  );
  assert.equal(invalid.ok, false);
  if (!invalid.ok) assert.equal(invalid.code, 'INVALID_INPUT');
  assert.equal(stripe.created.length, 0);
  assert.equal(parseAdminRefundInput({ orderNumber: '../x', amountMinor: 1, idempotencyKey: 'k' }).ok, false);

  const valid = await executeAdminRefund(
    {
      authorize: async () => ({ id: 'admin_server', role: 'ADMIN' }),
      repository: repo,
      stripe,
      now: () => NOW,
    },
    {
      orderNumber: 'ZKR-1',
      amountMinor: 2000,
      currency: 'usd',
      reason: 'customer_request',
      idempotencyKey: 'admin-valid',
      actorUserId: 'spoofed',
    }
  );
  assert.equal(valid.ok, true);
  assert.equal(stripe.created.length, 1);
  assert.equal(repo.transitions[0].actorUserId, 'admin_server');
});

test('M5 refund verification failure propagates local refund and order IDs to review', async () => {
  const repo = new MemoryRefundRepository();
  const stripe = new MockRefundStripe();
  const { result, stripeRefund } = await createPendingRefundFixture(repo, stripe, 2000, 'review-propagate');
  stripeRefund.status = 'succeeded';
  stripeRefund.amount = 1000;
  const captured: any[] = [];
  const events = new Map<string, any>();
  const webhookRepo: any = {
    async recordEvent(input: any) {
      const row = { id: 'row_1', ...input, status: 'RECEIVED', attempts: 0, leaseExpiresAt: null, nextAttemptAt: null, lastError: null, processedAt: null };
      events.set(input.eventId, row);
      return { event: row, created: true };
    },
    async claimEvent() {
      const row = events.get('evt_review_propagate');
      row.status = 'PROCESSING';
      row.attempts += 1;
      return row;
    },
    async markEventNeedsReview(input: any) {
      captured.push(input);
      events.get(input.eventId).status = 'NEEDS_REVIEW';
    },
    async markEventIgnored() {},
    async markEventProcessed() {},
    async markEventRetry() { return 'FAILED'; },
  };
  const webhookStripe: any = {
    async verifyWebhook(rawBody: string) {
      return JSON.parse(rawBody);
    },
  };
  const outcome = await processStripeWebhook(
    {
      repository: webhookRepo,
      stripe: webhookStripe,
      refunds: { repository: repo, stripe, expectedLivemode: false },
      expectedLivemode: false,
      now: () => NOW,
    },
    {
      rawBody: JSON.stringify({
        id: 'evt_review_propagate',
        type: 'refund.updated',
        created: 1,
        livemode: false,
        data: { object: { id: stripeRefund.id } },
      }),
      signature: 'sig',
    }
  );
  assert.equal(outcome.body.status, 'needs_review');
  assert.equal(captured.length, 1);
  assert.equal(captured[0].refundId, result.refund.id);
  assert.equal(captured[0].orderId, 'order_1');
});

test('M5 webhook processor routes verified refund events through the inbox', async () => {
  const repo = new MemoryRefundRepository();
  const stripe = new MockRefundStripe();
  const { stripeRefund } = await createPendingRefundFixture(repo, stripe, 2000, 'route-1');
  stripeRefund.status = 'succeeded';

  const events = new Map<string, any>();
  const webhookRepo: any = {
    async recordEvent(input: any) {
      const row = {
        id: 'row_1',
        ...input,
        status: 'RECEIVED',
        attempts: 0,
        nextAttemptAt: null,
        leaseExpiresAt: null,
        lastError: null,
        processedAt: null,
      };
      events.set(input.eventId, row);
      return { event: row, created: true };
    },
    async claimEvent(input: any) {
      const row = events.get(input.eventId);
      row.status = 'PROCESSING';
      row.attempts += 1;
      return row;
    },
    async markEventProcessed(eventId: string, now: Date) {
      const row = events.get(eventId);
      row.status = 'PROCESSED';
      row.processedAt = now;
    },
    async markEventIgnored(eventId: string, reason: string, now: Date) {
      const row = events.get(eventId);
      row.status = 'IGNORED';
      row.lastError = reason;
      row.processedAt = now;
    },
    async markEventNeedsReview(input: any) {
      const row = events.get(input.eventId);
      row.status = 'NEEDS_REVIEW';
      row.lastError = input.reason;
    },
    async markEventRetry() {
      return 'FAILED';
    },
  };
  const webhookStripe: any = {
    async verifyWebhook(rawBody: string) {
      return JSON.parse(rawBody);
    },
  };

  const payload = JSON.stringify({
    id: 'evt_route_refund',
    type: 'refund.updated',
    created: 1,
    livemode: false,
    data: { object: { id: stripeRefund.id } },
  });
  const outcome = await processStripeWebhook(
    {
      repository: webhookRepo,
      stripe: webhookStripe,
      refunds: { repository: repo, stripe, expectedLivemode: false },
      expectedLivemode: false,
      now: () => NOW,
    },
    { rawBody: payload, signature: 'sig' }
  );
  assert.equal(outcome.statusCode, 200);
  assert.equal(outcome.body.status, 'refund_processed');
  assert.equal(events.get('evt_route_refund').status, 'PROCESSED');
  assert.equal(repo.order.paymentStatus, 'PARTIALLY_REFUNDED');
  assert.equal(repo.order.amountRefundedMinor, 2000);
});
