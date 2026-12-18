import test from 'node:test';

// Offline checkout tests run with an explicit Stripe test-mode configuration.
process.env.STRIPE_EXPECTED_MODE = 'test';
process.env.STRIPE_SECRET_KEY = 'sk_test_offline';
process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY = 'pk_test_offline';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { executeCheckout } from '../src/lib/checkout-service';
import {
  buildStripeCheckoutSessionParams,
  classifyStripeCreationFailure,
  deriveStripeIdempotencyKey,
  generateCheckoutIdempotencyKey,
  getStripeSessionLookupWindow,
  SESSION_LOOKUP_TRAILING_GRACE_MS,
  isValidCheckoutIdempotencyKey,
  moneyToMinorUnits,
} from '../src/lib/checkout-idempotency';
import {
  acquireCheckoutIdempotencyKey,
  clearCheckoutIdempotencyKey,
  getOrCreateCheckoutIdempotencyKeyForItems,
  shouldClearCheckoutIdempotencyKeyOnResult,
  type CheckoutKeyStorage,
  type CheckoutLockManager,
} from '../src/lib/checkout-client-key';
import {
  priceCheckoutLines,
  type PricingProduct,
  type PricingVariant,
} from '../src/lib/checkout-pricing';
import {
  calculateCartTotalsMinor,
  freeShippingRemainingMinor,
} from '../src/lib/cart-totals';
import {
  ActiveCheckoutConflictError,
  IdempotencyKeyConflictError,
  type CheckoutAttemptRecord,
  type CheckoutLogger,
  type CheckoutOrderItemRecord,
  type CheckoutOrderRecord,
  type CheckoutRepository,
  type CheckoutResult,
  type CreateCheckoutAttemptInput,
  type PaymentAttemptStatusValue,
  type StripeCheckoutAdapter,
  type StripeCheckoutSession,
} from '../src/lib/checkout-types';
import {
  NO_RELEASE_ORDER_STATUSES,
  canReleaseOrderStock,
  getCheckoutSuccessView,
  releaseUnpaidOrderWhere,
  type LineInput,
} from '../src/lib/order-policy';

const silentLogger: CheckoutLogger = {
  info() {},
  warn() {},
  error() {},
};

type TestProduct = PricingProduct & {
  isActive?: boolean;
  deletedAt?: Date | null;
};
type TestVariant = PricingVariant;

type StoredOrder = Omit<CheckoutOrderRecord, 'items'> & {
  items: CheckoutOrderItemRecord[];
};

type StoredAttempt = Omit<CheckoutAttemptRecord, 'order'> & {
  cartFingerprint?: string | null;
  activeSlot?: string | null;
};

class InMemoryCheckoutRepository implements CheckoutRepository {
  products: TestProduct[] = [];
  variants: TestVariant[] = [];
  orders = new Map<string, StoredOrder>();
  attempts = new Map<string, StoredAttempt>();
  releaseCalls = 0;
  promoteCalls = 0;
  failNextPromote = false;
  failNextAtomicRelease = false;
  failNextAtomicAttemptUpdate = false;
  private orderSeq = 0;
  private attemptSeq = 0;

  constructor(
    private now: () => Date,
    products: TestProduct[],
    variants: TestVariant[] = []
  ) {
    this.products = products.map((product) => ({ ...product }));
    this.variants = variants.map((variant) => ({ ...variant }));
  }

  getStock(productId: string): number {
    return this.products.find((product) => product.id === productId)?.stock ?? -1;
  }

  getVariantStock(variantId: string): number {
    return this.variants.find((variant) => variant.id === variantId)?.stock ?? -1;
  }

  allAttempts(): CheckoutAttemptRecord[] {
    return [...this.attempts.values()].map((attempt) => this.buildRecord(attempt));
  }

  patchAttempt(attemptId: string, patch: Partial<StoredAttempt>): void {
    const attempt = this.attempts.get(attemptId);
    assert.ok(attempt, 'attempt exists for patch');
    Object.assign(attempt, patch);
  }

  private buildRecord(attempt: StoredAttempt): CheckoutAttemptRecord {
    const order = this.orders.get(attempt.orderId);
    assert.ok(order, 'attempt order exists');
    return {
      ...attempt,
      order: {
        ...order,
        items: order.items.map((item) => ({ ...item })),
      },
    };
  }

  async findAttemptByKey(
    userId: string,
    idempotencyKey: string
  ): Promise<CheckoutAttemptRecord | null> {
    for (const attempt of this.attempts.values()) {
      if (
        attempt.userId === userId &&
        attempt.idempotencyKey === idempotencyKey
      ) {
        return this.buildRecord(attempt);
      }
    }
    return null;
  }

  async findAttemptById(
    attemptId: string
  ): Promise<CheckoutAttemptRecord | null> {
    const attempt = this.attempts.get(attemptId);
    return attempt ? this.buildRecord(attempt) : null;
  }

  async findActiveAttemptByCart(
    userId: string,
    cartFingerprint: string
  ): Promise<CheckoutAttemptRecord | null> {
    for (const attempt of this.attempts.values()) {
      if (
        attempt.userId === userId &&
        attempt.activeSlot === cartFingerprint &&
        ['CREATING', 'OPEN'].includes(attempt.status)
      ) {
        return this.buildRecord(attempt);
      }
    }
    return null;
  }

  async createAttemptWithOrder(
    input: CreateCheckoutAttemptInput
  ): Promise<CheckoutAttemptRecord> {
    for (const attempt of this.attempts.values()) {
      if (
        attempt.userId === input.userId &&
        attempt.idempotencyKey === input.idempotencyKey
      ) {
        throw new IdempotencyKeyConflictError();
      }
      if (
        attempt.userId === input.userId &&
        attempt.activeSlot === input.cartFingerprint &&
        ['CREATING', 'OPEN'].includes(attempt.status)
      ) {
        throw new ActiveCheckoutConflictError();
      }
    }

    const requestedProductIds = new Set(input.items.map((item) => item.productId));
    const requestedVariantIds = new Set(
      input.items
        .map((item) => item.variantId)
        .filter((value): value is string => Boolean(value))
    );

    const products = this.products.filter(
      (product) =>
        requestedProductIds.has(product.id) &&
        product.isActive !== false &&
        !product.deletedAt
    );
    const variants = this.variants.filter((variant) =>
      requestedVariantIds.has(variant.id)
    );

    const pricing = priceCheckoutLines(input.items, products, variants);

    for (const line of pricing.lines) {
      if (line.variantId) {
        const variant = this.variants.find((item) => item.id === line.variantId);
        assert.ok(variant);
        variant.stock -= line.quantity;
      } else {
        const product = this.products.find((item) => item.id === line.productId);
        assert.ok(product);
        product.stock -= line.quantity;
      }
    }

    const createdAt = this.now();
    this.orderSeq += 1;
    const orderId = `order_${this.orderSeq}`;
    const orderNumber = `TEST-${this.orderSeq}`;
    const order: StoredOrder = {
      id: orderId,
      orderNumber,
      userId: input.userId,
      status: 'PENDING',
      paymentStatus: 'PENDING',
      currency: pricing.currency,
      total: `${Math.floor(pricing.totalMinor / 100)}.${String(
        pricing.totalMinor % 100
      ).padStart(2, '0')}`,
      shippingAddress: input.shippingAddress,
      paymentMethod: input.paymentMethod,
      items: pricing.lines.map((line) => ({
        productId: line.productId,
        variantId: line.variantId,
        quantity: line.quantity,
      })),
      needsReview: false,
      needsReviewReason: null,
    };
    this.orders.set(orderId, order);

    this.attemptSeq += 1;
    const attempt: StoredAttempt = {
      id: `attempt_${this.attemptSeq}`,
      orderId,
      userId: input.userId,
      idempotencyKey: input.idempotencyKey,
      cartFingerprint: input.cartFingerprint,
      activeSlot: input.cartFingerprint,
      amountMinor: pricing.totalMinor,
      currency: pricing.currency,
      status: 'CREATING',
      stripeSessionId: null,
      stripeSessionUrl: null,
      expiresAt: input.plannedExpiresAt,
      failureCode: null,
      lastError: null,
      needsReview: false,
      needsReviewReason: null,
      createdAt,
      updatedAt: createdAt,
    };
    this.attempts.set(attempt.id, attempt);

    return this.buildRecord(attempt);
  }

  async promoteAttemptToOpen(
    attemptId: string,
    session: { id: string; url: string; expiresAt: Date | null }
  ): Promise<boolean> {
    this.promoteCalls += 1;
    if (this.failNextPromote) {
      this.failNextPromote = false;
      throw new Error('simulated database failure after Stripe creation');
    }

    for (const other of this.attempts.values()) {
      if (
        other.id !== attemptId &&
        other.stripeSessionId &&
        other.stripeSessionId === session.id
      ) {
        throw Object.assign(new Error('unique stripeSessionId'), {
          code: 'P2002',
          meta: { target: ['stripeSessionId'] },
        });
      }
    }

    const attempt = this.attempts.get(attemptId);
    if (!attempt || attempt.status !== 'CREATING') return false;
    if (attempt.stripeSessionId && attempt.stripeSessionId !== session.id) {
      return false;
    }

    attempt.status = 'OPEN';
    attempt.stripeSessionId = session.id;
    attempt.stripeSessionUrl = session.url;
    if (session.expiresAt) attempt.expiresAt = session.expiresAt;
    attempt.failureCode = null;
    attempt.lastError = null;
    attempt.updatedAt = this.now();
    return true;
  }

  async recordAttemptError(
    attemptId: string,
    data: {
      lastError: string;
      needsReview?: boolean;
      needsReviewReason?: string | null;
    }
  ): Promise<void> {
    const attempt = this.attempts.get(attemptId);
    if (!attempt || !['CREATING', 'OPEN'].includes(attempt.status)) return;
    attempt.lastError = data.lastError;
    if (data.needsReview !== undefined) attempt.needsReview = data.needsReview;
    if (data.needsReviewReason !== undefined) {
      attempt.needsReviewReason = data.needsReviewReason;
    }
    attempt.updatedAt = this.now();
  }

  restoreStock(order: StoredOrder): void {
    for (const item of order.items) {
      if (item.variantId) {
        const variant = this.variants.find((entry) => entry.id === item.variantId);
        if (variant) variant.stock += item.quantity;
      } else {
        const product = this.products.find(
          (entry) => entry.id === item.productId
        );
        if (product) product.stock += item.quantity;
      }
    }
  }

  private snapshotState() {
    return {
      products: this.products.map((product) => ({ ...product })),
      variants: this.variants.map((variant) => ({ ...variant })),
      orders: new Map(
        [...this.orders.entries()].map(([id, order]) => [
          id,
          { ...order, items: order.items.map((item) => ({ ...item })) },
        ])
      ),
      attempts: new Map(
        [...this.attempts.entries()].map(([id, attempt]) => [
          id,
          { ...attempt },
        ])
      ),
      releaseCalls: this.releaseCalls,
    };
  }

  private restoreState(snapshot: ReturnType<InMemoryCheckoutRepository['snapshotState']>) {
    this.products = snapshot.products;
    this.variants = snapshot.variants;
    this.orders = snapshot.orders;
    this.attempts = snapshot.attempts;
    this.releaseCalls = snapshot.releaseCalls;
  }

  private releaseOrderInTransaction(orderNumber: string): boolean {
    this.releaseCalls += 1;
    const order = [...this.orders.values()].find(
      (entry) => entry.orderNumber === orderNumber
    );
    if (!order || !canReleaseOrderStock(order)) return false;
    order.status = 'FAILED';
    this.restoreStock(order);
    return true;
  }

  async failAttemptAndReleaseOrder(
    attemptId: string,
    orderNumber: string,
    data: { failureCode: string; lastError: string }
  ): Promise<{ released: boolean; attemptUpdated: boolean }> {
    const snapshot = this.snapshotState();
    try {
      if (this.failNextAtomicRelease) {
        this.failNextAtomicRelease = false;
        throw new Error('simulated release transaction failure');
      }

      const released = this.releaseOrderInTransaction(orderNumber);
      if (!released) return { released: false, attemptUpdated: false };

      if (this.failNextAtomicAttemptUpdate) {
        this.failNextAtomicAttemptUpdate = false;
        throw new Error('simulated attempt update failure');
      }

      const attempt = this.attempts.get(attemptId);
      if (!attempt || attempt.status !== 'CREATING' || attempt.stripeSessionId) {
        throw new Error('simulated attempt state update rejected');
      }
      attempt.status = 'FAILED';
      attempt.activeSlot = null;
      attempt.failureCode = data.failureCode;
      attempt.lastError = data.lastError;
      attempt.updatedAt = this.now();
      return { released: true, attemptUpdated: true };
    } catch (error) {
      this.restoreState(snapshot);
      throw error;
    }
  }

  async expireAttemptAndReleaseOrder(
    attemptId: string,
    orderNumber: string,
    expectedSessionId: string
  ): Promise<{ released: boolean; attemptUpdated: boolean }> {
    const snapshot = this.snapshotState();
    try {
      if (this.failNextAtomicRelease) {
        this.failNextAtomicRelease = false;
        throw new Error('simulated release transaction failure');
      }

      const released = this.releaseOrderInTransaction(orderNumber);
      if (!released) return { released: false, attemptUpdated: false };

      if (this.failNextAtomicAttemptUpdate) {
        this.failNextAtomicAttemptUpdate = false;
        throw new Error('simulated attempt update failure');
      }

      const attempt = this.attempts.get(attemptId);
      if (
        !attempt ||
        !['CREATING', 'OPEN'].includes(attempt.status) ||
        attempt.stripeSessionId !== expectedSessionId
      ) {
        throw new Error('simulated attempt state update rejected');
      }
      attempt.status = 'EXPIRED';
      attempt.activeSlot = null;
      attempt.lastError = null;
      attempt.updatedAt = this.now();
      return { released: true, attemptUpdated: true };
    } catch (error) {
      this.restoreState(snapshot);
      throw error;
    }
  }

  async flagOrderNeedsReview(orderId: string, reason: string): Promise<void> {
    const order = this.orders.get(orderId);
    if (!order || order.paymentStatus !== 'PENDING') return;
    order.needsReview = true;
    order.needsReviewReason = reason;
  }
}

type CreateDefault = () => Promise<StripeCheckoutSession>;

class MockStripe implements StripeCheckoutAdapter {
  createCalls: Array<{
    params: Record<string, unknown>;
    options: { idempotencyKey: string };
  }> = [];
  findCalls = 0;
  storedByKey = new Map<
    string,
    { paramsJson: string; session: StripeCheckoutSession }
  >();
  sessionsById = new Map<string, StripeCheckoutSession>();
  private counter = 0;

  createOverride:
    | ((
        params: Record<string, unknown>,
        options: { idempotencyKey: string },
        defaultCreate: CreateDefault
      ) => Promise<StripeCheckoutSession>)
    | null = null;
  retrieveOverride:
    | ((sessionId: string) => Promise<StripeCheckoutSession>)
    | null = null;
  findOverride:
    | ((input: {
        attemptId: string;
        orderNumber: string;
        createdAt: Date;
        now: Date;
      }) => Promise<StripeCheckoutSession[]>)
    | null = null;

  async defaultCreate(
    params: Record<string, unknown>,
    options: { idempotencyKey: string }
  ): Promise<StripeCheckoutSession> {
    const paramsJson = JSON.stringify(params);
    const existing = this.storedByKey.get(options.idempotencyKey);
    if (existing) {
      if (existing.paramsJson !== paramsJson) {
        throw Object.assign(
          new Error('Keys for idempotent requests can only be used with the same parameters'),
          {
            type: 'StripeIdempotencyError',
            code: 'idempotency_error',
          }
        );
      }
      return existing.session;
    }

    this.counter += 1;
    const id = `cs_test_${this.counter}`;
    const metadata = (params.metadata as Record<string, string>) ?? {};
    const lineItems = params.line_items as Array<{
      price_data: { currency: string; unit_amount: number };
    }>;
    const line = lineItems[0];
    const session: StripeCheckoutSession = {
      id,
      url: `https://checkout.stripe.com/c/pay/${id}`,
      status: 'open',
      payment_status: 'unpaid',
      expires_at:
        typeof params.expires_at === 'number'
          ? params.expires_at
          : Math.floor(Date.now() / 1000) + 3600,
      amount_total: line.price_data.unit_amount,
      currency: line.price_data.currency,
      metadata,
      client_reference_id:
        typeof params.client_reference_id === 'string'
          ? params.client_reference_id
          : null,
      livemode: false,
    };

    this.storedByKey.set(options.idempotencyKey, { paramsJson, session });
    this.sessionsById.set(id, session);
    return session;
  }

  async createSession(
    params: Record<string, unknown>,
    options: { idempotencyKey: string }
  ): Promise<StripeCheckoutSession> {
    this.createCalls.push({ params, options });
    if (this.createOverride) {
      return this.createOverride(params, options, () =>
        this.defaultCreate(params, options)
      );
    }
    return this.defaultCreate(params, options);
  }

  async retrieveSession(sessionId: string): Promise<StripeCheckoutSession> {
    if (this.retrieveOverride) return this.retrieveOverride(sessionId);
    const session = this.sessionsById.get(sessionId);
    if (!session) {
      throw Object.assign(new Error('No such checkout session'), {
        type: 'StripeInvalidRequestError',
        code: 'resource_missing',
      });
    }
    return session;
  }

  async findSessionsForAttempt(input: {
    attemptId: string;
    orderNumber: string;
    createdAt: Date;
    now: Date;
  }): Promise<StripeCheckoutSession[]> {
    this.findCalls += 1;
    if (this.findOverride) return this.findOverride(input);
    return [];
  }

  markSessionPaid(sessionId: string): void {
    const session = this.sessionsById.get(sessionId);
    assert.ok(session, 'session exists');
    session.payment_status = 'paid';
    session.status = 'complete';
  }
}

const KEY = '11111111-1111-4111-8111-111111111111';
const SECOND_KEY = '22222222-2222-4222-8222-222222222222';

function createHarness(options?: {
  products?: TestProduct[];
  variants?: TestVariant[];
}) {
  let now = new Date('2026-12-16T10:00:00.000Z');
  const products: TestProduct[] = options?.products ?? [
    {
      id: 'p1',
      name: 'Test Product',
      sku: 'SKU-1',
      price: '25.00',
      stock: 10,
    },
  ];
  const variants = options?.variants ?? [];
  const repository = new InMemoryCheckoutRepository(
    () => now,
    products,
    variants
  );
  const stripe = new MockStripe();
  const deps = {
    repository,
    stripe,
    appUrl: 'https://shop.example',
    clock: () => now,
    logger: silentLogger,
  };

  return {
    repository,
    stripe,
    deps,
    advanceMs(ms: number) {
      now = new Date(now.getTime() + ms);
    },
  };
}

function checkoutInput(overrides: Partial<Parameters<typeof executeCheckout>[1]> = {}) {
  return {
    userId: 'user-1',
    idempotencyKey: KEY,
    items: [{ productId: 'p1', variantId: undefined, quantity: 2 }],
    shippingAddress: {
      fullName: 'Ada Lovelace',
      email: 'ada@example.com',
      phone: '+15550000000',
      address: '1 Main Street',
      city: 'Metropolis',
      postalCode: '12345',
    },
    paymentMethod: 'card',
    ...overrides,
  };
}

function expectState<T extends CheckoutResult['state']>(
  result: CheckoutResult,
  state: T
): Extract<CheckoutResult, { state: T }> {
  assert.equal(result.state, state, `expected ${state}, got ${result.state}`);
  return result as Extract<CheckoutResult, { state: T }>;
}

test('M2 validates checkout idempotency key format and length', () => {
  assert.equal(isValidCheckoutIdempotencyKey(KEY), true);
  assert.equal(isValidCheckoutIdempotencyKey(generateCheckoutIdempotencyKey()), true);
  assert.equal(isValidCheckoutIdempotencyKey('short'), false);
  assert.equal(isValidCheckoutIdempotencyKey('x'.repeat(129)), false);
  assert.equal(isValidCheckoutIdempotencyKey('has spaces and !!!'), false);
  assert.equal(isValidCheckoutIdempotencyKey(null), false);
});

test('M2 converts decimal money to minor units without floating drift', () => {
  assert.equal(moneyToMinorUnits('19.99'), 1999);
  assert.equal(moneyToMinorUnits('1.005'), 101);
  assert.equal(moneyToMinorUnits('53.98'), 5398);
  assert.equal(moneyToMinorUnits(-1), null);
});

test('M2 prices checkout server-side using database records and existing totals policy', () => {
  const pricing = priceCheckoutLines(
    [{ productId: 'p1', variantId: null, quantity: 2 }],
    [{ id: 'p1', name: 'Test Product', sku: 'SKU-1', price: '25.00', stock: 10 }],
    []
  );
  assert.equal(pricing.subtotalMinor, 5000);
  assert.equal(pricing.taxMinor, 500);
  assert.equal(pricing.shippingMinor, 1000);
  assert.equal(pricing.totalMinor, 6500);
  assert.equal(pricing.currency, 'USD');
  assert.equal(pricing.lines[0].unitPriceMinor, 2500);
});

test('M2 classifies definitive, review and uncertain Stripe creation errors', () => {
  assert.deepEqual(
    classifyStripeCreationFailure({ type: 'StripeAuthenticationError' }),
    { kind: 'definitive', code: 'StripeAuthenticationError' }
  );
  assert.deepEqual(
    classifyStripeCreationFailure({ type: 'StripePermissionError' }),
    { kind: 'definitive', code: 'StripePermissionError' }
  );
  assert.deepEqual(
    classifyStripeCreationFailure({ type: 'StripeInvalidRequestError' }),
    { kind: 'definitive', code: 'StripeInvalidRequestError' }
  );
  assert.deepEqual(
    classifyStripeCreationFailure({ type: 'StripeIdempotencyError' }),
    { kind: 'review', code: 'stripe_idempotency_conflict' }
  );
  assert.deepEqual(
    classifyStripeCreationFailure({ type: 'StripeRateLimitError', statusCode: 429 }),
    { kind: 'uncertain', code: 'stripe_rate_limit' }
  );
  assert.deepEqual(
    classifyStripeCreationFailure({ type: 'StripeConnectionError' }),
    { kind: 'uncertain', code: 'stripe_connection_error' }
  );
  assert.deepEqual(
    classifyStripeCreationFailure({ type: 'StripeAPIError', statusCode: 500 }),
    { kind: 'uncertain', code: 'stripe_server_error' }
  );
});

test('M2 invalid or contradictory Stripe mode config fails closed before order or Stripe work', async () => {
  const saved = {
    mode: process.env.STRIPE_EXPECTED_MODE,
    secret: process.env.STRIPE_SECRET_KEY,
    publishable: process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY,
  };
  try {
    const cases = [
      {
        label: 'missing expected mode',
        env: {
          STRIPE_EXPECTED_MODE: undefined,
          STRIPE_SECRET_KEY: 'sk_test_mode_guard',
          NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY: 'pk_test_mode_guard',
        },
      },
      {
        label: 'live keys with test mode',
        env: {
          STRIPE_EXPECTED_MODE: 'test',
          STRIPE_SECRET_KEY: 'sk_live_mode_guard',
          NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY: 'pk_live_mode_guard',
        },
      },
      {
        label: 'test keys with live mode',
        env: {
          STRIPE_EXPECTED_MODE: 'live',
          STRIPE_SECRET_KEY: 'sk_test_mode_guard',
          NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY: 'pk_test_mode_guard',
        },
      },
    ];

    for (const entry of cases) {
      for (const [key, value] of Object.entries(entry.env)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      const { repository, stripe, deps } = createHarness();
      const result = await executeCheckout(deps, checkoutInput());
      assert.equal(result.state, 'failed', entry.label);
      if (result.state === 'failed') {
        assert.equal(result.statusCode, 503, entry.label);
        assert.equal(result.code, 'stripe_mode_invalid', entry.label);
      }
      assert.equal(repository.allAttempts().length, 0, entry.label);
      assert.equal(repository.orders.size, 0, entry.label);
      assert.equal(repository.getStock('p1'), 10, entry.label);
      assert.equal(repository.releaseCalls, 0, entry.label);
      assert.equal(stripe.createCalls.length, 0, entry.label);
      assert.equal(stripe.findCalls, 0, entry.label);
    }
  } finally {
    if (saved.mode === undefined) delete process.env.STRIPE_EXPECTED_MODE;
    else process.env.STRIPE_EXPECTED_MODE = saved.mode;
    if (saved.secret === undefined) delete process.env.STRIPE_SECRET_KEY;
    else process.env.STRIPE_SECRET_KEY = saved.secret;
    if (saved.publishable === undefined) delete process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY;
    else process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY = saved.publishable;
  }
});

test('M2 first checkout creates one PaymentAttempt and persists the Stripe Session', async () => {
  const { repository, stripe, deps } = createHarness();

  const result = expectState(await executeCheckout(deps, checkoutInput()), 'open');
  assert.equal(result.reused, false);
  assert.equal(result.url, 'https://checkout.stripe.com/c/pay/cs_test_1');

  const attempts = repository.allAttempts();
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].status, 'OPEN');
  assert.equal(attempts[0].amountMinor, 6500);
  assert.equal(attempts[0].currency, 'USD');
  assert.equal(attempts[0].idempotencyKey, KEY);
  assert.equal(attempts[0].stripeSessionId, 'cs_test_1');
  assert.equal(attempts[0].stripeSessionUrl, result.url);
  assert.equal(repository.orders.size, 1);
  assert.equal(repository.getStock('p1'), 8);

  assert.equal(stripe.createCalls.length, 1);
  const call = stripe.createCalls[0];
  assert.equal(call.options.idempotencyKey, deriveStripeIdempotencyKey(result.attemptId));
  assert.equal(
    deriveStripeIdempotencyKey(result.attemptId),
    `zkr_checkout_attempt_${result.attemptId}`
  );
  assert.deepEqual(call.params.line_items, [
    {
      price_data: {
        currency: 'usd',
        product_data: { name: 'Order TEST-1' },
        unit_amount: 6500,
      },
      quantity: 1,
    },
  ]);
  assert.equal(call.params.mode, 'payment');
  assert.equal(call.params.client_reference_id, attempts[0].order.orderNumber);
  assert.deepEqual(call.params.metadata, {
    orderId: attempts[0].order.orderNumber,
    orderNumber: attempts[0].order.orderNumber,
    orderDbId: attempts[0].order.id,
    attemptId: attempts[0].id,
  });
  assert.deepEqual(call.params.payment_intent_data, {
    metadata: call.params.metadata,
  });
});

test('M2 same key and same payload reuses the same attempt and Stripe Session', async () => {
  const { repository, stripe, deps } = createHarness();

  const first = expectState(await executeCheckout(deps, checkoutInput()), 'open');
  const second = expectState(await executeCheckout(deps, checkoutInput()), 'open');

  assert.equal(second.reused, true);
  assert.equal(second.attemptId, first.attemptId);
  assert.equal(second.url, first.url);
  assert.equal(repository.allAttempts().length, 1);
  assert.equal(repository.orders.size, 1);
  assert.equal(repository.getStock('p1'), 8);
  assert.equal(stripe.createCalls.length, 1);
});

test('M2 same key with conflicting payload is rejected', async () => {
  const { repository, stripe, deps } = createHarness();

  const first = expectState(await executeCheckout(deps, checkoutInput()), 'open');
  const conflict = await executeCheckout(
    deps,
    checkoutInput({
      items: [{ productId: 'p1', variantId: undefined, quantity: 3 }],
    })
  );

  assert.equal(conflict.state, 'failed');
  if (conflict.state === 'failed') {
    assert.equal(conflict.statusCode, 409);
    assert.equal(conflict.code, 'idempotency_conflict');
  }
  assert.equal(repository.allAttempts().length, 1);
  assert.equal(repository.allAttempts()[0].id, first.attemptId);
  assert.equal(stripe.createCalls.length, 1);
  assert.equal(repository.getStock('p1'), 8);
});

test('M2 concurrent duplicate requests create one attempt, one order and one session', async () => {
  const { repository, stripe, deps } = createHarness();

  const [a, b] = await Promise.all([
    executeCheckout(deps, checkoutInput()),
    executeCheckout(deps, checkoutInput()),
  ]);
  const first = expectState(a, 'open');
  const second = expectState(b, 'open');

  assert.equal(first.attemptId, second.attemptId);
  assert.equal(first.url, second.url);
  assert.equal(repository.allAttempts().length, 1);
  assert.equal(repository.orders.size, 1);
  assert.equal(repository.getStock('p1'), 8);
  assert.ok(stripe.createCalls.length >= 1 && stripe.createCalls.length <= 2);
  const keys = new Set(stripe.createCalls.map((call) => call.options.idempotencyKey));
  assert.equal(keys.size, 1);
});

test('M2 definitive Stripe error fails the attempt, releases stock once and blocks reuse', async () => {
  const { repository, stripe, deps } = createHarness();
  stripe.createOverride = async () => {
    throw Object.assign(new Error('Invalid request'), {
      type: 'StripeInvalidRequestError',
      code: 'parameter_invalid',
    });
  };

  const result = await executeCheckout(deps, checkoutInput());
  assert.equal(result.state, 'failed');
  if (result.state === 'failed') {
    assert.equal(result.statusCode, 502);
    assert.equal(result.code, 'stripe_rejected');
  }

  const attempt = repository.allAttempts()[0];
  assert.equal(attempt.status, 'FAILED');
  assert.equal(attempt.failureCode, 'StripeInvalidRequestError');
  const order = repository.orders.get(attempt.orderId);
  assert.equal(order?.status, 'FAILED');
  assert.equal(repository.getStock('p1'), 10);
  assert.equal(repository.releaseCalls, 1);

  const retry = await executeCheckout(deps, checkoutInput());
  assert.equal(retry.state, 'terminal');
  if (retry.state === 'terminal') {
    assert.equal(retry.status, 'FAILED');
  }
  assert.equal(stripe.createCalls.length, 1);
  assert.equal(repository.releaseCalls, 1);
  assert.equal(repository.getStock('p1'), 10);
});

test('M2 network timeout leaves the attempt recoverable and retry reuses the same Stripe key', async () => {
  const { repository, stripe, deps } = createHarness();
  stripe.createOverride = async () => {
    throw Object.assign(new Error('timeout'), {
      type: 'StripeConnectionError',
      code: 'ETIMEDOUT',
    });
  };

  const first = expectState(await executeCheckout(deps, checkoutInput()), 'creating');
  assert.equal(first.retryable, true);

  let attempt = repository.allAttempts()[0];
  assert.equal(attempt.status, 'CREATING');
  assert.equal(attempt.stripeSessionId, null);
  assert.match(attempt.lastError ?? '', /stripe_connection_error/);
  assert.equal(repository.orders.get(attempt.orderId)?.status, 'PENDING');
  assert.equal(repository.getStock('p1'), 8);
  assert.equal(repository.releaseCalls, 0);

  stripe.createOverride = null;
  const retry = expectState(await executeCheckout(deps, checkoutInput()), 'open');
  attempt = repository.allAttempts()[0];
  assert.equal(retry.attemptId, attempt.id);
  assert.equal(attempt.status, 'OPEN');
  assert.ok(attempt.stripeSessionId);
  assert.ok(attempt.stripeSessionUrl);

  assert.equal(stripe.createCalls.length, 2);
  assert.equal(
    stripe.createCalls[0].options.idempotencyKey,
    stripe.createCalls[1].options.idempotencyKey
  );
  assert.deepEqual(stripe.createCalls[0].params, stripe.createCalls[1].params);
  assert.equal(repository.allAttempts().length, 1);
  assert.equal(repository.getStock('p1'), 8);
  assert.equal(repository.releaseCalls, 0);
});

test('M2 recovers a lost Stripe response with the same idempotency key and persists the original session', async () => {
  const { repository, stripe, deps } = createHarness();
  let lostOnce = false;
  stripe.createOverride = async (params, options, defaultCreate) => {
    const session = await defaultCreate();
    if (!lostOnce) {
      lostOnce = true;
      throw Object.assign(new Error('socket hang up'), {
        type: 'StripeConnectionError',
      });
    }
    return session;
  };

  const first = expectState(await executeCheckout(deps, checkoutInput()), 'creating');
  assert.equal(first.state, 'creating');
  const storedSessionId = stripe.sessionsById.keys().next().value as string;
  assert.ok(storedSessionId);
  assert.equal(repository.allAttempts()[0].stripeSessionId, null);
  assert.equal(repository.getStock('p1'), 8);
  assert.equal(repository.releaseCalls, 0);

  const retry = expectState(await executeCheckout(deps, checkoutInput()), 'open');
  const attempt = repository.allAttempts()[0];
  assert.equal(retry.attemptId, attempt.id);
  assert.equal(attempt.status, 'OPEN');
  assert.equal(attempt.stripeSessionId, storedSessionId);
  assert.equal(attempt.stripeSessionUrl, stripe.sessionsById.get(storedSessionId)?.url);
  assert.equal(stripe.createCalls.length, 2);
  assert.equal(
    stripe.createCalls[0].options.idempotencyKey,
    stripe.createCalls[1].options.idempotencyKey
  );
  assert.equal(stripe.sessionsById.size, 1);
  assert.equal(repository.getStock('p1'), 8);
  assert.equal(repository.releaseCalls, 0);
});

test('M2 rate limit and 5xx responses stay uncertain and do not release stock', async () => {
  for (const error of [
    { type: 'StripeRateLimitError', statusCode: 429 },
    { type: 'StripeAPIError', statusCode: 500 },
  ]) {
    const { repository, stripe, deps } = createHarness();
    stripe.createOverride = async () => {
      throw Object.assign(new Error('stripe error'), error);
    };

    const result = expectState(await executeCheckout(deps, checkoutInput()), 'creating');
    assert.equal(result.retryable, true);
    assert.equal(repository.allAttempts()[0].status, 'CREATING');
    assert.equal(repository.orders.values().next().value?.status, 'PENDING');
    assert.equal(repository.getStock('p1'), 8);
    assert.equal(repository.releaseCalls, 0);
  }
});

test('M2 post-retention uncertainty does not create a second Stripe Session automatically', async () => {
  const { repository, stripe, deps, advanceMs } = createHarness();
  stripe.createOverride = async () => {
    throw Object.assign(new Error('timeout'), {
      type: 'StripeConnectionError',
    });
  };

  await expectState(await executeCheckout(deps, checkoutInput()), 'creating');
  assert.equal(stripe.createCalls.length, 1);

  advanceMs(24 * 60 * 60 * 1000);
  stripe.createOverride = null;
  const result = await executeCheckout(deps, checkoutInput());

  assert.equal(result.state, 'review');
  if (result.state === 'review') {
    assert.equal(result.statusCode, 409);
    assert.equal(result.code, 'needs_review');
  }
  assert.equal(stripe.findCalls, 1);
  assert.equal(stripe.createCalls.length, 1);
  assert.equal(stripe.sessionsById.size, 0);

  const attempt = repository.allAttempts()[0];
  assert.equal(attempt.status, 'CREATING');
  assert.equal(attempt.needsReview, true);
  assert.equal(
    attempt.needsReviewReason,
    'ATTEMPT_CREATION_UNCONFIRMED_AFTER_RETENTION'
  );
  const order = repository.orders.get(attempt.orderId);
  assert.equal(order?.needsReview, true);
  assert.equal(repository.getStock('p1'), 8);
  assert.equal(repository.releaseCalls, 0);
});

test('M2 post-retention reconciliation adopts an existing open Stripe Session without creating another', async () => {
  const { repository, stripe, deps, advanceMs } = createHarness();
  stripe.createOverride = async () => {
    throw Object.assign(new Error('timeout'), {
      type: 'StripeConnectionError',
    });
  };

  await expectState(await executeCheckout(deps, checkoutInput()), 'creating');
  const firstCall = stripe.createCalls[0];
  const lostSession = await stripe.defaultCreate(
    firstCall.params,
    firstCall.options
  );

  advanceMs(24 * 60 * 60 * 1000);
  stripe.createOverride = null;
  stripe.findOverride = async () => [lostSession];

  const result = expectState(await executeCheckout(deps, checkoutInput()), 'open');
  assert.equal(result.reused, true);
  assert.equal(result.url, lostSession.url);
  assert.equal(stripe.createCalls.length, 1);
  assert.equal(stripe.findCalls, 1);
  const attempt = repository.allAttempts()[0];
  assert.equal(attempt.status, 'OPEN');
  assert.equal(attempt.stripeSessionId, lostSession.id);
});

test('M2 database failure after Stripe Session creation does not release stock and retry recovers', async () => {
  const { repository, stripe, deps } = createHarness();
  repository.failNextPromote = true;

  const first = expectState(await executeCheckout(deps, checkoutInput()), 'creating');
  assert.equal(first.statusCode, 503);
  assert.equal(first.code, 'session_persist_failed');

  let attempt = repository.allAttempts()[0];
  assert.equal(attempt.status, 'CREATING');
  assert.equal(attempt.stripeSessionId, null);
  assert.equal(repository.orders.get(attempt.orderId)?.status, 'PENDING');
  assert.equal(repository.getStock('p1'), 8);
  assert.equal(repository.releaseCalls, 0);
  assert.equal(stripe.createCalls.length, 1);
  const originalSessionId = stripe.sessionsById.keys().next().value as string;

  const retry = expectState(await executeCheckout(deps, checkoutInput()), 'open');
  attempt = repository.allAttempts()[0];
  assert.equal(retry.attemptId, attempt.id);
  assert.equal(attempt.status, 'OPEN');
  assert.equal(attempt.stripeSessionId, originalSessionId);
  assert.equal(attempt.stripeSessionUrl, stripe.sessionsById.get(originalSessionId)?.url);
  assert.equal(stripe.createCalls.length, 2);
  assert.equal(
    stripe.createCalls[0].options.idempotencyKey,
    stripe.createCalls[1].options.idempotencyKey
  );
  assert.equal(stripe.sessionsById.size, 1);
  assert.equal(repository.getStock('p1'), 8);
  assert.equal(repository.releaseCalls, 0);
});

test('M2 unauthenticated checkout is rejected before any repository or Stripe work', async () => {
  const { repository, stripe, deps } = createHarness();

  const result = await executeCheckout(deps, checkoutInput({ userId: '' }));
  assert.equal(result.state, 'failed');
  if (result.state === 'failed') {
    assert.equal(result.statusCode, 401);
  }
  assert.equal(repository.allAttempts().length, 0);
  assert.equal(repository.orders.size, 0);
  assert.equal(stripe.createCalls.length, 0);
});

test('M2 another user cannot reuse an existing attempt with the same key', async () => {
  const { repository, stripe, deps } = createHarness();

  const first = expectState(await executeCheckout(deps, checkoutInput()), 'open');
  const second = expectState(
    await executeCheckout(deps, checkoutInput({ userId: 'user-2' })),
    'open'
  );

  assert.notEqual(second.attemptId, first.attemptId);
  assert.notEqual(second.url, first.url);
  assert.equal(repository.allAttempts().length, 2);
  assert.equal(repository.orders.size, 2);
  assert.equal(repository.getStock('p1'), 6);
  assert.equal(stripe.createCalls.length, 2);

  const userOne = await repository.findAttemptByKey('user-1', KEY);
  const userTwo = await repository.findAttemptByKey('user-2', KEY);
  assert.equal(userOne?.id, first.attemptId);
  assert.equal(userTwo?.id, second.attemptId);
});

test('M2 success state cannot be inferred from a query string or an open session', async () => {
  const { repository, deps } = createHarness();

  const open = expectState(await executeCheckout(deps, checkoutInput()), 'open');
  const attempt = repository.allAttempts()[0];
  const order = repository.orders.get(attempt.orderId);
  assert.ok(order);
  assert.equal(attempt.status, 'OPEN');
  assert.equal(order.paymentStatus, 'PENDING');
  assert.equal(
    getCheckoutSuccessView('user-1', order).state,
    'processing'
  );
  assert.notEqual(getCheckoutSuccessView('user-1', order).state, 'confirmed');
  assert.equal(open.state, 'open');
});

test('M2 retrieving an already paid Stripe session does not mark the order or attempt PAID', async () => {
  const { repository, stripe, deps } = createHarness();

  const open = expectState(await executeCheckout(deps, checkoutInput()), 'open');
  const attempt = repository.allAttempts()[0];
  assert.ok(attempt.stripeSessionId);
  stripe.markSessionPaid(attempt.stripeSessionId);

  // Simulate a CREATING attempt with a known session reference to force
  // retrieval and verification of Stripe state.
  repository.patchAttempt(attempt.id, {
    status: 'CREATING',
    stripeSessionUrl: null,
  });

  const result = await executeCheckout(deps, checkoutInput());
  assert.equal(result.state, 'processing');
  assert.equal(open.url.length > 0, true);

  const after = repository.allAttempts()[0];
  assert.equal(after.status, 'CREATING');
  assert.equal(repository.orders.get(after.orderId)?.paymentStatus, 'PENDING');
  assert.equal(repository.getStock('p1'), 8);
});

test('M2 amount or currency mismatch between attempt and order is flagged for review without creating a session', async () => {
  const { repository, stripe, deps } = createHarness();
  stripe.createOverride = async () => {
    throw Object.assign(new Error('timeout'), { type: 'StripeConnectionError' });
  };

  await expectState(await executeCheckout(deps, checkoutInput()), 'creating');
  const attempt = repository.allAttempts()[0];
  repository.patchAttempt(attempt.id, { amountMinor: 1 });
  stripe.createOverride = null;

  const result = await executeCheckout(deps, checkoutInput());
  assert.equal(result.state, 'review');
  assert.equal(stripe.createCalls.length, 1);
  const after = repository.allAttempts()[0];
  assert.equal(after.needsReview, true);
  assert.equal(after.needsReviewReason, 'ATTEMPT_ORDER_AMOUNT_CURRENCY_MISMATCH');
  assert.equal(repository.releaseCalls, 0);
  assert.equal(repository.getStock('p1'), 8);
});

test('M2 builds deterministic session parameters for a within-retention retry', async () => {
  // First call times out so the attempt stays CREATING.
  const harness = createHarness();
  harness.stripe.createOverride = async () => {
    throw Object.assign(new Error('timeout'), { type: 'StripeConnectionError' });
  };
  await expectState(await executeCheckout(harness.deps, checkoutInput()), 'creating');
  const attempt = harness.repository.allAttempts()[0];
  const firstParams = buildStripeCheckoutSessionParams({
    attempt,
    order: attempt.order,
    appUrl: harness.deps.appUrl,
  });
  const secondParams = buildStripeCheckoutSessionParams({
    attempt,
    order: attempt.order,
    appUrl: harness.deps.appUrl,
  });
  assert.deepEqual(firstParams, secondParams);
  assert.equal(typeof firstParams.expires_at, 'number');
  assert.equal((firstParams.metadata as Record<string, string>).attemptId, attempt.id);
  assert.equal(
    (firstParams.metadata as Record<string, string>).orderNumber,
    attempt.order.orderNumber
  );
});

test('M2.1 legacy order creation exports are removed and checkout routes through executeCheckout', () => {
  const serviceSource = fs.readFileSync(
    path.join(process.cwd(), 'src/services/order.service.ts'),
    'utf8'
  );
  assert.doesNotMatch(serviceSource, /export\s+async\s+function\s+createOrder\b/);
  assert.doesNotMatch(serviceSource, /createOrderFromItems/);
  assert.doesNotMatch(serviceSource, /createPaymentIntent/);
  assert.doesNotMatch(serviceSource, /\.order\.create\s*\(/);

  const routeSource = fs.readFileSync(
    path.join(process.cwd(), 'src/app/api/checkout/route.ts'),
    'utf8'
  );
  assert.match(routeSource, /executeCheckout/);
  assert.doesNotMatch(routeSource, /createOrderFromItems/);
});

function createMemoryStorage(): {
  storage: CheckoutKeyStorage;
  data: Map<string, string>;
} {
  const data = new Map<string, string>();
  return {
    data,
    storage: {
      getItem(key) {
        return data.get(key) ?? null;
      },
      setItem(key, value) {
        data.set(key, value);
      },
      removeItem(key) {
        data.delete(key);
      },
    },
  };
}

function createSerialLockManager(): CheckoutLockManager {
  let chain: Promise<unknown> = Promise.resolve();
  return {
    request<T>(name: string, callback: () => Promise<T> | T): Promise<T> {
      assert.equal(name, 'zkr-checkout-idempotency');
      const run = chain.then(() => callback());
      chain = run.then(
        () => undefined,
        () => undefined
      );
      return run;
    },
  };
}

test('M2.1 Web Locks serializes tabs so two tabs reuse one checkout idempotency key', async () => {
  const { storage } = createMemoryStorage();
  const locks = createSerialLockManager();
  let generated = 0;
  const generateKey = () => `aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa${++generated}`;
  const items = [{ productId: 'p1', variantId: undefined, quantity: 2 }];

  const [a, b] = await Promise.all([
    getOrCreateCheckoutIdempotencyKeyForItems(items, {
      storage,
      locks,
      generateKey,
    }),
    getOrCreateCheckoutIdempotencyKeyForItems(items, {
      storage,
      locks,
      generateKey,
    }),
  ]);

  assert.equal(a, b);
  assert.equal(generated, 1);
  assert.equal(
    JSON.parse(storage.getItem('zkr-checkout-idempotency') ?? '{}').key,
    a
  );

  const changed = await getOrCreateCheckoutIdempotencyKeyForItems(
    [{ productId: 'p1', variantId: undefined, quantity: 3 }],
    { storage, locks, generateKey }
  );
  assert.notEqual(changed, a);
  assert.equal(generated, 2);
});

test('M2.1 localStorage lease fallback reuses and explicitly clears checkout keys', async () => {
  const { storage } = createMemoryStorage();
  const keys = [
    'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
    'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2',
    'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb3',
  ];
  let generated = 0;
  const options = {
    storage,
    locks: null,
    generateKey: () => keys[generated++],
  };

  const first = await acquireCheckoutIdempotencyKey('cart-fingerprint-a', options);
  const second = await acquireCheckoutIdempotencyKey('cart-fingerprint-a', options);
  assert.equal(first, second);
  assert.equal(generated, 1);
  assert.equal(storage.getItem('zkr-checkout-idempotency-lock'), null);

  const changed = await acquireCheckoutIdempotencyKey('cart-fingerprint-b', options);
  assert.notEqual(changed, first);
  assert.equal(generated, 2);

  await clearCheckoutIdempotencyKey(options);
  assert.equal(storage.getItem('zkr-checkout-idempotency'), null);
});

test('M2.1 idempotency conflict keeps the key and requires an explicit fresh checkout', async () => {
  assert.equal(shouldClearCheckoutIdempotencyKeyOnResult({ code: 'idempotency_conflict' }), false);
  assert.equal(shouldClearCheckoutIdempotencyKeyOnResult({ code: 'release_failed' }), false);
  assert.equal(shouldClearCheckoutIdempotencyKeyOnResult({ code: 'session_retrieve_failed' }), false);
  assert.equal(shouldClearCheckoutIdempotencyKeyOnResult({ code: 'stripe_rejected' }), true);
  assert.equal(shouldClearCheckoutIdempotencyKeyOnResult({ code: 'attempt_failed' }), true);
  assert.equal(shouldClearCheckoutIdempotencyKeyOnResult({ code: 'attempt_expired' }), true);
  assert.equal(shouldClearCheckoutIdempotencyKeyOnResult({ code: 'attempt_cancelled' }), true);

  const { storage } = createMemoryStorage();
  const locks = null;
  const generateKey = () => 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1';
  const key = await acquireCheckoutIdempotencyKey('cart-a', {
    storage,
    locks,
    generateKey,
  });

  assert.equal(shouldClearCheckoutIdempotencyKeyOnResult({ code: 'idempotency_conflict' }), false);
  assert.equal(await acquireCheckoutIdempotencyKey('cart-a', { storage, locks, generateKey }), key);
  await clearCheckoutIdempotencyKey({ storage, locks });
  assert.equal(storage.getItem('zkr-checkout-idempotency'), null);
});

test('M2.1 same key with different shipping address returns a recoverable 409 conflict', async () => {
  const { repository, stripe, deps } = createHarness();
  const first = expectState(await executeCheckout(deps, checkoutInput()), 'open');

  const conflict = await executeCheckout(
    deps,
    checkoutInput({
      shippingAddress: {
        fullName: 'Ada Lovelace',
        email: 'ada@example.com',
        phone: '+15550000000',
        address: '2 Other Street',
        city: 'Metropolis',
        postalCode: '12345',
      },
    })
  );

  assert.equal(conflict.state, 'failed');
  if (conflict.state === 'failed') {
    assert.equal(conflict.statusCode, 409);
    assert.equal(conflict.code, 'idempotency_conflict');
    assert.equal(conflict.orderNumber, first.orderNumber);
  }
  assert.equal(repository.allAttempts().length, 1);
  assert.equal(repository.orders.size, 1);
  assert.equal(repository.getStock('p1'), 8);
  assert.equal(stripe.createCalls.length, 1);
});

test('M2.1 post-retention lookup window covers delayed creation and caps at retention end', () => {
  const created = new Date('2026-12-16T10:00:00.000Z');
  const delayed = new Date(created.getTime() + 10 * 60 * 1000);
  const window = getStripeSessionLookupWindow(
    created,
    new Date(created.getTime() + 25 * 60 * 60 * 1000)
  );

  assert.ok(window.gte <= Math.floor(delayed.getTime() / 1000));
  assert.ok(window.lte >= Math.floor(delayed.getTime() / 1000));
  assert.equal(
    window.lte - window.gte,
    Math.floor(
      (24 * 60 * 60 * 1000 + 60 * 1000 + SESSION_LOOKUP_TRAILING_GRACE_MS) /
        1000
    )
  );

  const capped = getStripeSessionLookupWindow(
    created,
    new Date(created.getTime() + 48 * 60 * 60 * 1000)
  );
  assert.equal(
    capped.lte,
    Math.floor(
      (created.getTime() +
        24 * 60 * 60 * 1000 +
        SESSION_LOOKUP_TRAILING_GRACE_MS) /
        1000
    )
  );
});

test('M2.1 recovers a Session created more than five minutes after attempt creation after retention', async () => {
  const { repository, stripe, deps, advanceMs } = createHarness();
  stripe.createOverride = async () => {
    throw Object.assign(new Error('timeout'), {
      type: 'StripeConnectionError',
    });
  };

  await expectState(await executeCheckout(deps, checkoutInput()), 'creating');
  const firstCall = stripe.createCalls[0];

  advanceMs(10 * 60 * 1000);
  stripe.createOverride = async (params, options, defaultCreate) => {
    await defaultCreate();
    throw Object.assign(new Error('socket hang up'), {
      type: 'StripeConnectionError',
    });
  };

  await expectState(await executeCheckout(deps, checkoutInput()), 'creating');
  const lostSession = stripe.sessionsById.values().next().value as
    | StripeCheckoutSession
    | undefined;
  assert.ok(lostSession);
  assert.equal(stripe.createCalls.length, 2);
  assert.equal(stripe.sessionsById.size, 1);
  assert.deepEqual(stripe.createCalls[0].params, stripe.createCalls[1].params);

  advanceMs(24 * 60 * 60 * 1000);
  stripe.createOverride = null;
  const createdAt = new Date('2026-12-16T10:00:00.000Z');
  const delayedCreationSec = Math.floor(
    (createdAt.getTime() + 10 * 60 * 1000) / 1000
  );
  stripe.findOverride = async (input) => {
    const window = getStripeSessionLookupWindow(
      input.createdAt,
      input.now
    );
    assert.ok(window.gte <= delayedCreationSec);
    assert.ok(window.lte >= delayedCreationSec);
    return [lostSession];
  };

  const result = expectState(await executeCheckout(deps, checkoutInput()), 'open');
  assert.equal(result.reused, true);
  assert.equal(result.url, lostSession.url);
  assert.equal(stripe.createCalls.length, 2);
  assert.equal(stripe.findCalls, 1);
  assert.equal(firstCall.options.idempotencyKey, stripe.createCalls[1].options.idempotencyKey);
  const attempt = repository.allAttempts()[0];
  assert.equal(attempt.status, 'OPEN');
  assert.equal(attempt.stripeSessionId, lostSession.id);
});

test('M2.1 definitive Stripe failure keeps attempt retryable when release transaction fails', async () => {
  const { repository, stripe, deps } = createHarness();
  stripe.createOverride = async () => {
    throw Object.assign(new Error('Invalid request'), {
      type: 'StripeInvalidRequestError',
      code: 'parameter_invalid',
    });
  };
  repository.failNextAtomicRelease = true;

  const first = expectState(await executeCheckout(deps, checkoutInput()), 'creating');
  assert.equal(first.statusCode, 503);
  assert.equal(first.code, 'release_failed');
  assert.equal(first.retryable, true);

  let attempt = repository.allAttempts()[0];
  assert.equal(attempt.status, 'CREATING');
  assert.equal(attempt.failureCode, null);
  assert.equal(repository.orders.get(attempt.orderId)?.status, 'PENDING');
  assert.equal(repository.getStock('p1'), 8);
  assert.equal(repository.releaseCalls, 0);

  const retry = await executeCheckout(deps, checkoutInput());
  assert.equal(retry.state, 'failed');
  if (retry.state === 'failed') {
    assert.equal(retry.statusCode, 502);
    assert.equal(retry.code, 'stripe_rejected');
  }
  attempt = repository.allAttempts()[0];
  assert.equal(attempt.status, 'FAILED');
  assert.equal(repository.orders.get(attempt.orderId)?.status, 'FAILED');
  assert.equal(repository.getStock('p1'), 10);
  assert.equal(repository.releaseCalls, 1);
  assert.equal(stripe.createCalls.length, 2);
  assert.equal(
    stripe.createCalls[0].options.idempotencyKey,
    stripe.createCalls[1].options.idempotencyKey
  );
});

test('M2.1 attempt update failure rolls back order release and stock restoration', async () => {
  const { repository, stripe, deps } = createHarness();
  stripe.createOverride = async () => {
    throw Object.assign(new Error('Invalid request'), {
      type: 'StripeInvalidRequestError',
      code: 'parameter_invalid',
    });
  };
  repository.failNextAtomicAttemptUpdate = true;

  const first = expectState(await executeCheckout(deps, checkoutInput()), 'creating');
  assert.equal(first.statusCode, 503);
  assert.equal(first.code, 'release_failed');
  assert.equal(first.retryable, true);

  let attempt = repository.allAttempts()[0];
  assert.equal(attempt.status, 'CREATING');
  assert.equal(repository.orders.get(attempt.orderId)?.status, 'PENDING');
  assert.equal(repository.getStock('p1'), 8);
  assert.equal(repository.releaseCalls, 0);

  const retry = await executeCheckout(deps, checkoutInput());
  assert.equal(retry.state, 'failed');
  attempt = repository.allAttempts()[0];
  assert.equal(attempt.status, 'FAILED');
  assert.equal(repository.orders.get(attempt.orderId)?.status, 'FAILED');
  assert.equal(repository.getStock('p1'), 10);
  assert.equal(repository.releaseCalls, 1);
});

test('M2.1 repeated atomic release attempts restore stock only once', async () => {
  const { repository, stripe, deps } = createHarness();
  stripe.createOverride = async () => {
    throw Object.assign(new Error('timeout'), {
      type: 'StripeConnectionError',
    });
  };
  await expectState(await executeCheckout(deps, checkoutInput()), 'creating');
  const attempt = repository.allAttempts()[0];
  const orderNumber = attempt.order.orderNumber;

  const first = await repository.failAttemptAndReleaseOrder(
    attempt.id,
    orderNumber,
    { failureCode: 'test', lastError: 'test' }
  );
  assert.deepEqual(first, { released: true, attemptUpdated: true });
  assert.equal(repository.getStock('p1'), 10);
  assert.equal(repository.orders.get(attempt.orderId)?.status, 'FAILED');

  const second = await repository.failAttemptAndReleaseOrder(
    attempt.id,
    orderNumber,
    { failureCode: 'test', lastError: 'test' }
  );
  assert.deepEqual(second, { released: false, attemptUpdated: false });
  assert.equal(repository.getStock('p1'), 10);
  assert.equal(repository.orders.get(attempt.orderId)?.status, 'FAILED');
  assert.equal(repository.allAttempts()[0].status, 'FAILED');
});

test('M2.1 expired Session atomically releases order and expires attempt; release failure stays retryable', async () => {
  const { repository, stripe, deps } = createHarness();
  await expectState(await executeCheckout(deps, checkoutInput()), 'open');
  let attempt = repository.allAttempts()[0];
  assert.ok(attempt.stripeSessionId);
  const session = stripe.sessionsById.get(attempt.stripeSessionId);
  assert.ok(session);
  session.status = 'expired';
  repository.patchAttempt(attempt.id, {
    status: 'CREATING',
    stripeSessionUrl: null,
  });

  repository.failNextAtomicRelease = true;
  const failedRelease = expectState(await executeCheckout(deps, checkoutInput()), 'creating');
  assert.equal(failedRelease.statusCode, 503);
  assert.equal(failedRelease.code, 'release_failed');
  assert.equal(failedRelease.retryable, true);

  attempt = repository.allAttempts()[0];
  assert.equal(attempt.status, 'CREATING');
  assert.equal(repository.orders.get(attempt.orderId)?.status, 'PENDING');
  assert.equal(repository.getStock('p1'), 8);
  assert.equal(repository.releaseCalls, 0);

  const retry = await executeCheckout(deps, checkoutInput());
  assert.equal(retry.state, 'terminal');
  if (retry.state === 'terminal') {
    assert.equal(retry.status, 'EXPIRED');
    assert.equal(retry.code, 'attempt_expired');
  }
  attempt = repository.allAttempts()[0];
  assert.equal(attempt.status, 'EXPIRED');
  assert.equal(repository.orders.get(attempt.orderId)?.status, 'FAILED');
  assert.equal(repository.getStock('p1'), 10);
  assert.equal(repository.releaseCalls, 1);

  const repeat = await executeCheckout(deps, checkoutInput());
  assert.equal(repeat.state, 'terminal');
  assert.equal(repository.getStock('p1'), 10);
  assert.equal(repository.releaseCalls, 1);
});

test('M2.1 release read and write guards use the same statuses and block SHIPPED or DELIVERED', async () => {
  for (const status of ['SHIPPED', 'DELIVERED']) {
    assert.equal(canReleaseOrderStock({ paymentStatus: 'PENDING', status }), false);
  }
  assert.deepEqual(releaseUnpaidOrderWhere('order-1'), {
    id: 'order-1',
    paymentStatus: 'PENDING',
    status: { notIn: [...NO_RELEASE_ORDER_STATUSES] },
  });
  assert.ok(NO_RELEASE_ORDER_STATUSES.includes('SHIPPED'));
  assert.ok(NO_RELEASE_ORDER_STATUSES.includes('DELIVERED'));

  const { repository, stripe, deps } = createHarness();
  stripe.createOverride = async () => {
    throw Object.assign(new Error('timeout'), {
      type: 'StripeConnectionError',
    });
  };
  await expectState(await executeCheckout(deps, checkoutInput()), 'creating');
  const attempt = repository.allAttempts()[0];
  const order = repository.orders.get(attempt.orderId);
  assert.ok(order);

  // Simulate a concurrent fulfillment status change before guarded release.
  order.status = 'SHIPPED';
  stripe.createOverride = async () => {
    throw Object.assign(new Error('Invalid request'), {
      type: 'StripeInvalidRequestError',
      code: 'parameter_invalid',
    });
  };

  const result = await executeCheckout(deps, checkoutInput());
  assert.equal(result.state, 'review');
  const after = repository.allAttempts()[0];
  assert.equal(after.status, 'CREATING');
  assert.equal(after.needsReview, true);
  assert.equal(after.needsReviewReason, 'RELEASE_AND_ATTEMPT_STATE_INCONSISTENT');
  assert.equal(order.status, 'SHIPPED');
  assert.equal(order.needsReview, true);
  assert.equal(repository.getStock('p1'), 8);
});

test('M2.1 permanent Session retrieval error stops retries and flags review without releasing stock', async () => {
  const { repository, stripe, deps } = createHarness();
  await expectState(await executeCheckout(deps, checkoutInput()), 'open');
  const attempt = repository.allAttempts()[0];
  repository.patchAttempt(attempt.id, {
    status: 'CREATING',
    stripeSessionUrl: null,
  });
  stripe.retrieveOverride = async () => {
    throw Object.assign(new Error('No such checkout session'), {
      type: 'StripeInvalidRequestError',
      code: 'resource_missing',
    });
  };

  const result = await executeCheckout(deps, checkoutInput());
  assert.equal(result.state, 'review');
  if (result.state === 'review') {
    assert.equal(result.statusCode, 409);
    assert.equal(result.code, 'needs_review');
    assert.equal(result.reason, 'SESSION_RETRIEVE_StripeInvalidRequestError');
  }

  const after = repository.allAttempts()[0];
  assert.equal(after.status, 'CREATING');
  assert.notEqual(after.status, 'PAID');
  assert.equal(after.needsReview, true);
  assert.equal(after.needsReviewReason, 'SESSION_RETRIEVE_StripeInvalidRequestError');
  const order = repository.orders.get(after.orderId);
  assert.equal(order?.paymentStatus, 'PENDING');
  assert.notEqual(order?.paymentStatus, 'PAID');
  assert.equal(order?.needsReview, true);
  assert.equal(repository.getStock('p1'), 8);
  assert.equal(repository.releaseCalls, 0);
  assert.equal(stripe.createCalls.length, 1);
});

test('M2.1 transient Session retrieval error remains retryable without releasing stock', async () => {
  const { repository, stripe, deps } = createHarness();
  await expectState(await executeCheckout(deps, checkoutInput()), 'open');
  const attempt = repository.allAttempts()[0];
  repository.patchAttempt(attempt.id, {
    status: 'CREATING',
    stripeSessionUrl: null,
  });
  stripe.retrieveOverride = async () => {
    throw Object.assign(new Error('network timeout'), {
      type: 'StripeConnectionError',
    });
  };

  const result = expectState(await executeCheckout(deps, checkoutInput()), 'creating');
  assert.equal(result.retryable, true);
  assert.equal(result.code, 'session_retrieve_failed');
  const after = repository.allAttempts()[0];
  assert.equal(after.status, 'CREATING');
  assert.equal(after.needsReview, false);
  assert.equal(repository.orders.get(after.orderId)?.paymentStatus, 'PENDING');
  assert.equal(repository.getStock('p1'), 8);
  assert.equal(repository.releaseCalls, 0);
  assert.equal(stripe.createCalls.length, 1);
});

test('M2.1 server active checkout slot reuses one active attempt for the same cart with a different key', async () => {
  const { repository, stripe, deps } = createHarness();
  const first = expectState(await executeCheckout(deps, checkoutInput()), 'open');
  const second = expectState(
    await executeCheckout(deps, checkoutInput({ idempotencyKey: SECOND_KEY })),
    'open'
  );

  assert.equal(second.reused, true);
  assert.equal(second.attemptId, first.attemptId);
  assert.equal(second.url, first.url);
  assert.equal(repository.allAttempts().length, 1);
  assert.equal(repository.orders.size, 1);
  assert.equal(repository.getStock('p1'), 8);
  assert.equal(stripe.createCalls.length, 1);
});

test('M2.1 server active checkout slot rejects a different cart payload key with 409', async () => {
  const { repository, stripe, deps } = createHarness();
  await expectState(await executeCheckout(deps, checkoutInput()), 'open');
  const conflict = await executeCheckout(
    deps,
    checkoutInput({
      idempotencyKey: SECOND_KEY,
      shippingAddress: {
        fullName: 'Ada Lovelace',
        email: 'ada@example.com',
        phone: '+15550000000',
        address: '2 Other Street',
        city: 'Metropolis',
        postalCode: '12345',
      },
    })
  );

  assert.equal(conflict.state, 'failed');
  if (conflict.state === 'failed') {
    assert.equal(conflict.statusCode, 409);
    assert.equal(conflict.code, 'idempotency_conflict');
  }
  assert.equal(repository.orders.size, 1);
  assert.equal(repository.getStock('p1'), 8);
  assert.equal(stripe.createCalls.length, 1);
});

test('M2.1 terminal attempt releases active slot so a fresh key can start a new checkout', async () => {
  const { repository, stripe, deps } = createHarness();
  stripe.createOverride = async () => {
    throw Object.assign(new Error('Invalid request'), {
      type: 'StripeInvalidRequestError',
      code: 'parameter_invalid',
    });
  };
  await executeCheckout(deps, checkoutInput());
  assert.equal(repository.getStock('p1'), 10);

  stripe.createOverride = null;
  const second = expectState(
    await executeCheckout(deps, checkoutInput({ idempotencyKey: SECOND_KEY })),
    'open'
  );
  assert.equal(second.reused, false);
  assert.equal(repository.orders.size, 2);
  assert.equal(repository.allAttempts().length, 2);
  assert.equal(repository.getStock('p1'), 8);
});

test('cart totals shared policy matches server pricing at the shipping boundary', () => {
  assert.deepEqual(
    calculateCartTotalsMinor([{ unitPriceMinor: 5000, quantity: 2 }]),
    { subtotalMinor: 10000, taxMinor: 1000, shippingMinor: 1000, totalMinor: 12000 }
  );
  assert.deepEqual(
    calculateCartTotalsMinor([{ unitPriceMinor: 10001, quantity: 1 }]),
    { subtotalMinor: 10001, taxMinor: 1000, shippingMinor: 0, totalMinor: 11001 }
  );
  assert.equal(freeShippingRemainingMinor(10000), 1);
  assert.equal(freeShippingRemainingMinor(10001), 0);

  const product: PricingProduct = {
    id: 'p1',
    name: 'Test Product',
    sku: 'SKU-1',
    price: 50,
    stock: 10,
  };
  const priced = priceCheckoutLines(
    [{ productId: 'p1', quantity: 2 }],
    [product],
    []
  );
  const shared = calculateCartTotalsMinor(
    priced.lines.map((line) => ({
      unitPriceMinor: line.unitPriceMinor,
      quantity: line.quantity,
    }))
  );
  assert.equal(shared.subtotalMinor, priced.subtotalMinor);
  assert.equal(shared.taxMinor, priced.taxMinor);
  assert.equal(shared.shippingMinor, priced.shippingMinor);
  assert.equal(shared.totalMinor, priced.totalMinor);
});

test('partially refunded paid orders remain confirmed on checkout success', () => {
  assert.deepEqual(
    getCheckoutSuccessView('user-1', {
      orderNumber: 'ZKR-1',
      userId: 'user-1',
      paymentStatus: 'PARTIALLY_REFUNDED',
      status: 'CONFIRMED',
    }),
    { state: 'confirmed', orderNumber: 'ZKR-1' }
  );
});
