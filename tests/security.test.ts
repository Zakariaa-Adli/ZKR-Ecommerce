import test from 'node:test';
import assert from 'node:assert/strict';

import {
  getLoginRejectionReason,
  getSessionIdentity,
  isSessionRevokedByPasswordChange,
  normalizeEmail,
} from '../src/lib/auth-policy';
import {
  canAccessAdmin,
  hasPermission,
  normalizeRole,
} from '../src/lib/permissions';
import {
  isAllowlistedAdmin,
  ADMIN_ALLOWLIST,
} from '../src/lib/admin-allowlist';
import {
  ownedCartItemWhere,
  removeOwnedCartItem,
  updateOwnedCartItem,
  type CartItemStore,
} from '../src/lib/cart-ownership';
import {
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
} from '../src/lib/auth-errors';
import {
  passwordSchema,
  registerSchema,
  updateProfileSchema,
} from '../src/lib/validations';
import {
  createPurposeToken,
  isPurposeToken,
} from '../src/lib/token-purpose';
import {
  consumeRateLimit,
  createRateLimitStore,
  pruneRateLimitStore,
} from '../src/lib/rate-limit-core';
import { getClientIp } from '../src/lib/request-ip';
import {
  deliverEmail,
  describeEmailFailure,
  escapeHtml,
  isEmailAccepted,
  isPlaceholderSender,
  normalizeAppBaseUrl,
  resolveEmailConfig,
} from '../src/lib/email';
import { validateEnv } from '../src/lib/env';
import {
  validateAdminFulfillmentTransition,
} from '../src/lib/order-transition-policy';
import {
  applyAdminFulfillmentTransition,
} from '../src/lib/order-transition-service';
import {
  canMarkOrderPaid,
  canReleaseOrderStock,
  checkoutOrderId,
  classifyChargeRefund,
  getCheckoutSuccessView,
  isDefinitiveStripeCreationFailure,
  isPaidCheckoutSession,
  mergeLineItems,
  normalizeQuantity,
  stockGuardWhere,
} from '../src/lib/order-policy';

const activeVerified = {
  password: 'hashed-password',
  emailVerified: new Date(),
  status: 'active',
  deletedAt: null,
};

function createCartStore(owners: Record<string, string>) {
  const calls: Array<{ operation: string; args: any }> = [];

  const store: CartItemStore = {
    async updateMany(args) {
      calls.push({ operation: 'update', args });
      const owner = owners[String(args.where.id)];
      const userId = (args.where.cart as { userId: string }).userId;
      return { count: owner === userId ? 1 : 0 };
    },
    async deleteMany(args) {
      calls.push({ operation: 'delete', args });
      const owner = owners[String(args.where.id)];
      const userId = (args.where.cart as { userId: string }).userId;
      return { count: owner === userId ? 1 : 0 };
    },
  };

  return { store, calls };
}

// ---------------------------------------------------------------------------
// Login policy
// ---------------------------------------------------------------------------

test('normalizes email consistently', () => {
  assert.equal(normalizeEmail('  User@Example.COM '), 'user@example.com');
});

test('rejects an unknown account', () => {
  assert.equal(getLoginRejectionReason(null), 'not_found');
});

test('rejects an account without a password', () => {
  assert.equal(
    getLoginRejectionReason({ ...activeVerified, password: null }),
    'no_password'
  );
});

test('rejects an unverified credentials account', () => {
  assert.equal(
    getLoginRejectionReason({ ...activeVerified, emailVerified: null }),
    'unverified'
  );
});

test('rejects a suspended account', () => {
  assert.equal(
    getLoginRejectionReason({ ...activeVerified, status: 'suspended' }),
    'suspended'
  );
});

test('rejects a soft-deleted account', () => {
  assert.equal(
    getLoginRejectionReason({ ...activeVerified, deletedAt: new Date() }),
    'deleted'
  );
});

test('accepts an active, verified account', () => {
  assert.equal(getLoginRejectionReason(activeVerified), null);
});

// ---------------------------------------------------------------------------
// Session identity and role changes
// ---------------------------------------------------------------------------

test('reflects a role change from the database record', () => {
  const before = getSessionIdentity({
    role: 'CUSTOMER',
    status: 'active',
    deletedAt: null,
  });
  const after = getSessionIdentity({
    role: 'ADMIN',
    status: 'active',
    deletedAt: null,
  });

  assert.equal(before.role, 'CUSTOMER');
  assert.equal(before.invalid, false);
  assert.equal(after.role, 'ADMIN');
  assert.equal(after.invalid, false);
});

test('invalidates a suspended session', () => {
  const identity = getSessionIdentity({
    role: 'ADMIN',
    status: 'suspended',
    deletedAt: null,
  });

  assert.equal(identity.invalid, true);
  assert.equal(identity.role, 'CUSTOMER');
});

test('invalidates a deleted session', () => {
  const identity = getSessionIdentity({
    role: 'MANAGER',
    status: 'active',
    deletedAt: new Date(),
  });

  assert.equal(identity.invalid, true);
});

test('invalidates a missing user', () => {
  assert.equal(getSessionIdentity(null).invalid, true);
});

test('treats a missing status as active', () => {
  const identity = getSessionIdentity({
    role: 'EMPLOYEE',
    status: null,
    deletedAt: null,
  });

  assert.equal(identity.invalid, false);
  assert.equal(identity.role, 'EMPLOYEE');
});

test('revokes a session issued before a password change', () => {
  const issuedAt = 1_700_000_000; // seconds
  const changedAfter = new Date((issuedAt + 60) * 1000);
  const changedBefore = new Date((issuedAt - 60) * 1000);

  assert.equal(isSessionRevokedByPasswordChange(issuedAt, changedAfter), true);
  assert.equal(isSessionRevokedByPasswordChange(issuedAt, changedBefore), false);
});

test('does not revoke a session without a password change timestamp', () => {
  assert.equal(isSessionRevokedByPasswordChange(1_700_000_000, null), false);
  assert.equal(isSessionRevokedByPasswordChange(null, new Date()), false);
});

test('allows a token issued after the password change', () => {
  const changedAt = new Date(1_700_000_000 * 1000);

  assert.equal(isSessionRevokedByPasswordChange(1_700_000_100, changedAt), false);
});

test('downgrades an unknown role to CUSTOMER', () => {
  assert.equal(normalizeRole('VIEWER'), 'CUSTOMER');
  assert.equal(normalizeRole(undefined), 'CUSTOMER');
});

// ---------------------------------------------------------------------------
// Permission matrix
// ---------------------------------------------------------------------------

test('customers cannot access the admin area', () => {
  assert.equal(canAccessAdmin('CUSTOMER'), false);
});

test('employees get read-only admin access', () => {
  assert.equal(canAccessAdmin('EMPLOYEE'), true);
  assert.equal(hasPermission('EMPLOYEE', 'catalog:read'), true);
  assert.equal(hasPermission('EMPLOYEE', 'orders:read'), true);
  assert.equal(hasPermission('EMPLOYEE', 'catalog:write'), false);
  assert.equal(hasPermission('EMPLOYEE', 'orders:write'), false);
  assert.equal(hasPermission('EMPLOYEE', 'customers:read'), false);
});

test('managers can manage catalog and orders but not users', () => {
  assert.equal(hasPermission('MANAGER', 'catalog:write'), true);
  assert.equal(hasPermission('MANAGER', 'orders:write'), true);
  assert.equal(hasPermission('MANAGER', 'customers:read'), true);
  assert.equal(hasPermission('MANAGER', 'users:manage'), false);
  assert.equal(hasPermission('MANAGER', 'roles:manage'), false);
});

test('admins can manage users but not roles', () => {
  assert.equal(hasPermission('ADMIN', 'users:manage'), true);
  assert.equal(hasPermission('ADMIN', 'roles:manage'), false);
});

test('admins can operate every admin module without role management', () => {
  const adminPermissions = [
    'admin:access',
    'analytics:read',
    'catalog:read',
    'catalog:write',
    'orders:read',
    'orders:write',
    'refunds:write',
    'customers:read',
    'users:manage',
  ] as const;

  assert.equal(canAccessAdmin('ADMIN'), true);
  for (const permission of adminPermissions) {
    assert.equal(hasPermission('ADMIN', permission), true, permission);
  }
  assert.equal(hasPermission('ADMIN', 'roles:manage'), false);
});

test('customers are denied every admin permission', () => {
  const adminPermissions = [
    'admin:access',
    'analytics:read',
    'catalog:read',
    'catalog:write',
    'orders:read',
    'orders:write',
    'refunds:write',
    'customers:read',
    'users:manage',
    'roles:manage',
  ] as const;

  assert.equal(canAccessAdmin('CUSTOMER'), false);
  for (const permission of adminPermissions) {
    assert.equal(hasPermission('CUSTOMER', permission), false, permission);
  }
});

test('email HTML escaping neutralizes markup in user-controlled values', () => {
  assert.equal(
    escapeHtml('<script>alert("x")</script> & \'quoted\''),
    '&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;quoted&#39;'
  );
});

test('only super admins can manage roles', () => {
  assert.equal(hasPermission('SUPER_ADMIN', 'roles:manage'), true);
  assert.equal(canAccessAdmin('SUPER_ADMIN'), true);
});

// ---------------------------------------------------------------------------
// Role escalation through profile/registration input
// ---------------------------------------------------------------------------

test('registration input cannot set a role', () => {
  const parsed = registerSchema.parse({
    firstName: 'Ada',
    lastName: 'Lovelace',
    email: 'ada@example.com',
    password: 'Strong1!',
    confirmPassword: 'Strong1!',
    role: 'SUPER_ADMIN',
  } as any);

  assert.equal((parsed as any).role, undefined);
});

test('profile input cannot set a role', () => {
  const parsed = updateProfileSchema.parse({
    firstName: 'Ada',
    lastName: 'Lovelace',
    phone: '',
    role: 'SUPER_ADMIN',
  } as any);

  assert.equal((parsed as any).role, undefined);
});

// ---------------------------------------------------------------------------
// Cart ownership
// ---------------------------------------------------------------------------

test('scopes cart mutations to the authenticated user cart', () => {
  const where = ownedCartItemWhere('user-a', 'item-1');

  assert.deepEqual(where, {
    id: 'item-1',
    cart: { userId: 'user-a' },
  });
});

test('user A can update their own cart item', async () => {
  const { store } = createCartStore({ 'item-a': 'user-a' });

  const result = await updateOwnedCartItem(store, 'user-a', 'item-a', 2);

  assert.deepEqual(result, { success: true });
});

test('user B cannot update user A cart item', async () => {
  const { store } = createCartStore({ 'item-a': 'user-a' });

  const result = await updateOwnedCartItem(store, 'user-b', 'item-a', 2);

  assert.deepEqual(result, {
    success: false,
    error: 'Cart item not found',
  });
});

test('user B cannot remove user A cart item', async () => {
  const { store } = createCartStore({ 'item-a': 'user-a' });

  const result = await removeOwnedCartItem(store, 'user-b', 'item-a');

  assert.deepEqual(result, {
    success: false,
    error: 'Cart item not found',
  });
});

test('quantity zero removes only an owned item', async () => {
  const { store, calls } = createCartStore({ 'item-a': 'user-a' });

  const result = await updateOwnedCartItem(store, 'user-a', 'item-a', 0);

  assert.deepEqual(result, { success: true });
  assert.equal(calls[0].operation, 'delete');
});

// ---------------------------------------------------------------------------
// Error responses
// ---------------------------------------------------------------------------

test('authorization errors expose the correct status codes', () => {
  assert.equal(new UnauthorizedError().statusCode, 401);
  assert.equal(new ForbiddenError().statusCode, 403);
  assert.equal(new NotFoundError().statusCode, 404);
});

// ---------------------------------------------------------------------------
// Token purpose separation
// ---------------------------------------------------------------------------

test('tags a token with the action it was issued for', () => {
  assert.equal(createPurposeToken('reset', 'abc123'), 'reset-abc123');
  assert.equal(createPurposeToken('verify', 'abc123'), 'verify-abc123');
});

test('does not accept a verification token as a reset token', () => {
  const token = createPurposeToken('verify', 'abc123');

  assert.equal(isPurposeToken(token, 'verify'), true);
  assert.equal(isPurposeToken(token, 'reset'), false);
});

test('does not accept a reset token as a verification token', () => {
  const token = createPurposeToken('reset', 'abc123');

  assert.equal(isPurposeToken(token, 'reset'), true);
  assert.equal(isPurposeToken(token, 'verify'), false);
});

test('rejects empty, bare-prefix and non-string tokens', () => {
  assert.equal(isPurposeToken('', 'reset'), false);
  assert.equal(isPurposeToken('reset-', 'reset'), false);
  assert.equal(isPurposeToken(undefined, 'reset'), false);
  assert.equal(isPurposeToken(42, 'reset'), false);
});

// ---------------------------------------------------------------------------
// Password policy
// ---------------------------------------------------------------------------

test('rejects a weak password on reset', () => {
  assert.equal(passwordSchema.safeParse('password').success, false);
  assert.equal(passwordSchema.safeParse('Strong1!').success, true);
});

// ---------------------------------------------------------------------------
// Rate limiting
// ---------------------------------------------------------------------------

test('allows requests up to the limit and blocks the next one', () => {
  const store = createRateLimitStore();
  const now = 1_000_000;

  for (let i = 0; i < 3; i++) {
    assert.equal(consumeRateLimit(store, 'login:ip:1.2.3.4', 3, 60_000, now).success, true);
  }

  const blocked = consumeRateLimit(store, 'login:ip:1.2.3.4', 3, 60_000, now);

  assert.equal(blocked.success, false);
  assert.equal(blocked.remaining, 0);
  assert.ok(blocked.retryAfterSeconds > 0);
});

test('starts a new window after the window expires', () => {
  const store = createRateLimitStore();
  const now = 1_000_000;

  assert.equal(consumeRateLimit(store, 'k', 1, 60_000, now).success, true);
  assert.equal(consumeRateLimit(store, 'k', 1, 60_000, now + 1).success, false);
  assert.equal(consumeRateLimit(store, 'k', 1, 60_000, now + 60_001).success, true);
});

test('keeps separate counters per key', () => {
  const store = createRateLimitStore();
  const now = 1_000_000;

  consumeRateLimit(store, 'email:a', 1, 60_000, now);

  assert.equal(consumeRateLimit(store, 'email:b', 1, 60_000, now).success, true);
});

test('prunes expired windows', () => {
  const store = createRateLimitStore();

  consumeRateLimit(store, 'old', 5, 1000, 1000);
  pruneRateLimitStore(store, 5000);

  assert.equal(store.size, 0);
});

test('reads the client IP from forwarded headers', () => {
  assert.equal(getClientIp({ 'x-forwarded-for': '1.2.3.4, 5.6.7.8' }), '1.2.3.4');
  assert.equal(getClientIp({ 'x-real-ip': '9.9.9.9' }), '9.9.9.9');
  assert.equal(getClientIp({}), 'unknown');
  assert.equal(getClientIp(null), 'unknown');
});

// ---------------------------------------------------------------------------
// Analytics boundary
// ---------------------------------------------------------------------------

test('employees cannot read revenue analytics', () => {
  assert.equal(hasPermission('EMPLOYEE', 'analytics:read'), false);
  assert.equal(hasPermission('MANAGER', 'analytics:read'), true);
  assert.equal(hasPermission('CUSTOMER', 'analytics:read'), false);
});

// ---------------------------------------------------------------------------
// Environment validation
// ---------------------------------------------------------------------------

const validEnv = {
  DATABASE_URL: 'postgresql://user:pass@localhost:5432/db?schema=public',
  AUTH_SECRET: 'a'.repeat(40),
  NEXTAUTH_URL: 'http://localhost:3000',
};

test('accepts a complete development environment', () => {
  assert.deepEqual(validateEnv(validEnv), []);
});

test('rejects a missing database URL', () => {
  const issues = validateEnv({ ...validEnv, DATABASE_URL: '' });

  assert.equal(issues.some((i) => i.key === 'DATABASE_URL' && i.severity === 'error'), true);
});

test('rejects a non-PostgreSQL database URL', () => {
  const issues = validateEnv({ ...validEnv, DATABASE_URL: 'mysql://x' });

  assert.equal(issues.some((i) => i.key === 'DATABASE_URL'), true);
});

test('rejects a missing auth secret', () => {
  const issues = validateEnv({ ...validEnv, AUTH_SECRET: '' });

  assert.equal(issues.some((i) => i.key === 'AUTH_SECRET'), true);
});

test('requires a strong secret and public URL in production', () => {
  const issues = validateEnv(
    { ...validEnv, AUTH_SECRET: 'short', NEXTAUTH_URL: '' },
    { production: true }
  );

  assert.equal(issues.some((i) => i.key === 'AUTH_SECRET'), true);
  assert.equal(issues.some((i) => i.key === 'NEXTAUTH_URL'), true);
});

test('warns about half-configured optional integrations', () => {
  const issues = validateEnv({ ...validEnv, GOOGLE_CLIENT_ID: 'id' });

  assert.equal(
    issues.some((i) => i.key === 'GOOGLE_CLIENT_SECRET' && i.severity === 'warning'),
    true
  );
});

// ---------------------------------------------------------------------------
// Checkout and payment policy
// ---------------------------------------------------------------------------

test('accepts whole quantities within bounds only', () => {
  assert.equal(normalizeQuantity(1), 1);
  assert.equal(normalizeQuantity(100), 100);
  assert.equal(normalizeQuantity(0), null);
  assert.equal(normalizeQuantity(-2), null);
  assert.equal(normalizeQuantity(1.5), null);
  assert.equal(normalizeQuantity(101), null);
  assert.equal(normalizeQuantity('2'), null);
});

test('merges duplicate cart lines so the stock check covers the total', () => {
  const merged = mergeLineItems([
    { productId: 'p1', quantity: 2 },
    { productId: 'p1', quantity: 3 },
    { productId: 'p2', variantId: 'v1', quantity: 1 },
  ]);

  assert.deepEqual(merged, [
    { productId: 'p1', variantId: null, quantity: 5 },
    { productId: 'p2', variantId: 'v1', quantity: 1 },
  ]);
});

test('rejects a merged quantity above the limit', () => {
  assert.equal(
    mergeLineItems([
      { productId: 'p1', quantity: 90 },
      { productId: 'p1', quantity: 20 },
    ]),
    null
  );
});

test('rejects empty, malformed and oversized carts', () => {
  assert.equal(mergeLineItems([]), null);
  assert.equal(mergeLineItems([{ productId: '', quantity: 1 }]), null);
  assert.equal(mergeLineItems([{ productId: 'p1', quantity: 0 }]), null);
  assert.equal(mergeLineItems([null]), null);
});

test('stock decrement is guarded by available quantity', () => {
  assert.deepEqual(stockGuardWhere('p1', 3), { id: 'p1', stock: { gte: 3 } });
});

test('only a paid checkout session confirms an order', () => {
  assert.equal(isPaidCheckoutSession({ payment_status: 'paid' }), true);
  assert.equal(isPaidCheckoutSession({ payment_status: 'unpaid' }), false);
  assert.equal(isPaidCheckoutSession({}), false);
  assert.equal(isPaidCheckoutSession(null), false);
});

test('reads the order number from checkout metadata', () => {
  assert.equal(checkoutOrderId({ metadata: { orderId: 'ZKR-1' } }), 'ZKR-1');
  assert.equal(checkoutOrderId({ metadata: null }), null);
  assert.equal(checkoutOrderId({}), null);
});

test('never pays a closed order twice', () => {
  assert.equal(canMarkOrderPaid({ paymentStatus: 'PENDING', status: 'PENDING' }), true);
  assert.equal(canMarkOrderPaid({ paymentStatus: 'PAID', status: 'CONFIRMED' }), false);
  assert.equal(canMarkOrderPaid({ paymentStatus: 'PENDING', status: 'CANCELLED' }), false);
  assert.equal(canMarkOrderPaid({ paymentStatus: 'PENDING', status: 'REFUNDED' }), false);
});

test('releases stock only for an unpaid, unshipped order', () => {
  assert.equal(canReleaseOrderStock({ paymentStatus: 'PENDING', status: 'PENDING' }), true);
  assert.equal(canReleaseOrderStock({ paymentStatus: 'PAID', status: 'CONFIRMED' }), false);
  assert.equal(canReleaseOrderStock({ paymentStatus: 'PENDING', status: 'FAILED' }), false);
  assert.equal(canReleaseOrderStock({ paymentStatus: 'PENDING', status: 'SHIPPED' }), false);
});

test('only definitive Stripe creation failures allow automatic release', () => {
  assert.equal(
    isDefinitiveStripeCreationFailure({ type: 'StripeAuthenticationError' }),
    true
  );
  assert.equal(
    isDefinitiveStripeCreationFailure({ type: 'StripeInvalidRequestError' }),
    true
  );
  assert.equal(
    isDefinitiveStripeCreationFailure({ type: 'StripePermissionError' }),
    true
  );
  assert.equal(
    isDefinitiveStripeCreationFailure({ type: 'StripeConnectionError' }),
    false
  );
  assert.equal(isDefinitiveStripeCreationFailure({ type: 'StripeAPIError' }), false);
  assert.equal(
    isDefinitiveStripeCreationFailure({ type: 'StripeRateLimitError' }),
    false
  );
  assert.equal(isDefinitiveStripeCreationFailure(new Error('timeout')), false);
  assert.equal(isDefinitiveStripeCreationFailure(null), false);
});

test('classifies full, partial and unknown charge refunds', () => {
  assert.equal(
    classifyChargeRefund({ amount: 1000, amount_refunded: 1000, refunded: true }),
    'full'
  );
  assert.equal(
    classifyChargeRefund({ amount: 1000, amount_refunded: 250, refunded: false }),
    'partial'
  );
  assert.equal(
    classifyChargeRefund({ amount: 1000, amount_refunded: 1000, refunded: false }),
    'full'
  );
  assert.equal(classifyChargeRefund({ amount: 1000, amount_refunded: 0 }), 'unknown');
  assert.equal(classifyChargeRefund({ refunded: false }), 'unknown');
  assert.equal(classifyChargeRefund(null), 'unknown');
});

const successOrder = {
  orderNumber: 'ZKR-1',
  userId: 'user-a',
  paymentStatus: 'PAID',
  status: 'CONFIRMED',
};

test('confirms checkout success only for the owner paid order', () => {
  assert.deepEqual(getCheckoutSuccessView('user-a', successOrder), {
    state: 'confirmed',
    orderNumber: 'ZKR-1',
  });
});

test('never shows a pending order as confirmed', () => {
  assert.deepEqual(
    getCheckoutSuccessView('user-a', {
      ...successOrder,
      paymentStatus: 'PENDING',
      status: 'PENDING',
    }),
    { state: 'processing', orderNumber: 'ZKR-1' }
  );
  assert.deepEqual(getCheckoutSuccessView('user-a', null), {
    state: 'processing',
    orderNumber: null,
  });
  assert.deepEqual(getCheckoutSuccessView(null, successOrder), {
    state: 'processing',
    orderNumber: null,
  });
});

test('does not expose another customer order on checkout success', () => {
  assert.deepEqual(getCheckoutSuccessView('user-b', successOrder), {
    state: 'processing',
    orderNumber: null,
  });
});

test('shows refunded or cancelled orders as not confirmed', () => {
  assert.deepEqual(
    getCheckoutSuccessView('user-a', {
      ...successOrder,
      paymentStatus: 'REFUNDED',
      status: 'REFUNDED',
    }),
    { state: 'not_confirmed', orderNumber: 'ZKR-1' }
  );
  assert.deepEqual(
    getCheckoutSuccessView('user-a', {
      ...successOrder,
      paymentStatus: 'PENDING',
      status: 'CANCELLED',
    }),
    { state: 'not_confirmed', orderNumber: 'ZKR-1' }
  );
});

test('warns when a pooled Neon URL has no direct URL', () => {
  const issues = validateEnv({
    ...validEnv,
    DATABASE_URL: 'postgresql://user:pass@ep-x-pooler.eu.aws.neon.tech/db',
  });

  assert.equal(issues.some((i) => i.key === 'DIRECT_URL' && i.severity === 'warning'), true);
});

test('admin allowlist contains exactly the two personal emails', () => {
  assert.equal(ADMIN_ALLOWLIST.length, 2);
  assert.ok(ADMIN_ALLOWLIST.includes('zr7791474@gmail.com'));
  assert.ok(ADMIN_ALLOWLIST.includes('zakariaaadlii@gmail.com'));
});

test('admin allowlist normalizes email before comparison', () => {
  assert.equal(isAllowlistedAdmin('  Zr7791474@Gmail.com  '), true);
  assert.equal(isAllowlistedAdmin('ZAKARIAAADLII@GMAIL.COM'), true);
});

test('admin allowlist rejects non-allowlisted emails', () => {
  assert.equal(isAllowlistedAdmin('admin@zkrstore.com'), false);
  assert.equal(isAllowlistedAdmin('customer@zkrstore.com'), false);
  assert.equal(isAllowlistedAdmin('viewer@zkrstore.com'), false);
  assert.equal(isAllowlistedAdmin('attacker@example.com'), false);
  assert.equal(isAllowlistedAdmin(''), false);
});

test('admin allowlist rejects partial or similar emails', () => {
  assert.equal(isAllowlistedAdmin('zr7791474@gmail.com.evil.com'), false);
  assert.equal(isAllowlistedAdmin('prefix-zr7791474@gmail.com'), false);
  assert.equal(isAllowlistedAdmin('zr7791474+admin@gmail.com'), false);
});

test('admin allowlist does not include demo accounts', () => {
  for (const email of ['admin@zkrstore.com', 'customer@zkrstore.com', 'viewer@zkrstore.com']) {
    assert.equal(isAllowlistedAdmin(email), false, `${email} should not be allowlisted`);
  }
});

// ---------------------------------------------------------------------------
// Email delivery configuration and safety
// ---------------------------------------------------------------------------

const silentEmailLogger = {
  info() {},
  warn() {},
  error() {},
};

const productionEmailEnv = {
  NODE_ENV: 'production',
  RESEND_API_KEY: 're_test_key',
  EMAIL_FROM: 'ZKR Store <noreply@zkrstore.com>',
  NEXT_PUBLIC_APP_URL: 'https://zkr-ecommerce.vercel.app',
};

const emailOptions = {
  to: 'customer@example.invalid',
  subject: 'Verify your account',
  html: '<p>Verify</p>',
  text: 'Verify',
};

test('email is accepted only after the provider accepts the message', async () => {
  let sent: Record<string, unknown> | null = null;
  const provider = {
    send: async (payload: Record<string, unknown>) => {
      sent = payload;
      return { data: { id: 'email_123' } };
    },
  };

  const result = await deliverEmail(emailOptions, {
    env: productionEmailEnv,
    provider: provider as any,
    logger: silentEmailLogger,
  });

  assert.equal(result.success, true);
  assert.equal(result.devOutbox, undefined);
  assert.equal(isEmailAccepted(result), true);
  assert.ok(sent);
  assert.equal((sent as any).from, productionEmailEnv.EMAIL_FROM);
  assert.deepEqual((sent as any).to, [emailOptions.to]);
});

test('rejects a provider response for an unverified sender domain', async () => {
  const provider = {
    send: async () => ({
      error: {
        name: 'validation_error',
        message: 'The zkrstore.com domain is not verified. Please, add and verify your domain',
      },
    }),
  };

  const result = await deliverEmail(emailOptions, {
    env: productionEmailEnv,
    provider: provider as any,
    logger: silentEmailLogger,
  });

  assert.equal(result.success, false);
  if (!result.success) {
    assert.equal(result.code, 'provider_rejected');
    assert.match(describeEmailFailure(result.error), /domain is not verified/);
  }
  assert.equal(isEmailAccepted(result), false);
});

test('rejects placeholder sender domains before calling the provider', async () => {
  let called = false;
  const provider = {
    send: async () => {
      called = true;
      return { data: { id: 'should_not_happen' } };
    },
  };

  const result = await deliverEmail(emailOptions, {
    env: { ...productionEmailEnv, EMAIL_FROM: 'ZKR Store <noreply@yourdomain.com>' },
    provider: provider as any,
    logger: silentEmailLogger,
  });

  assert.equal(result.success, false);
  if (!result.success) {
    assert.equal(result.code, 'placeholder_sender');
  }
  assert.equal(called, false);
  assert.equal(isPlaceholderSender('noreply@yourdomain.com'), true);
  assert.equal(isPlaceholderSender('test@example.invalid'), true);
  assert.equal(isPlaceholderSender('ZKR <onboarding@resend.dev>'), false);
  assert.equal(isPlaceholderSender('ZKR <noreply@zkrstore.com>'), false);
});

test('fails clearly when email configuration is missing', async () => {
  let called = false;
  const provider = {
    send: async () => {
      called = true;
      return { data: { id: 'should_not_happen' } };
    },
  };

  const noKey = await deliverEmail(emailOptions, {
    env: { ...productionEmailEnv, RESEND_API_KEY: '' },
    provider: provider as any,
    logger: silentEmailLogger,
  });
  assert.equal(noKey.success, false);
  if (!noKey.success) assert.equal(noKey.code, 'not_configured');

  const noFrom = await deliverEmail(emailOptions, {
    env: { ...productionEmailEnv, EMAIL_FROM: '' },
    provider: provider as any,
    logger: silentEmailLogger,
  });
  assert.equal(noFrom.success, false);
  if (!noFrom.success) assert.equal(noFrom.code, 'missing_from');

  assert.equal(called, false);
  assert.equal(isEmailAccepted(noKey), false);
  assert.equal(isEmailAccepted(noFrom), false);
});

test('handles provider errors and redacts personal data from failure text', async () => {
  const provider = {
    send: async () => {
      throw new Error(
        'Request failed for owner@example.com with key re_secret123 and Bearer abc123'
      );
    },
  };

  const result = await deliverEmail(emailOptions, {
    env: productionEmailEnv,
    provider: provider as any,
    logger: silentEmailLogger,
  });

  assert.equal(result.success, false);
  if (!result.success) {
    assert.equal(result.code, 'provider_error');
    const text = describeEmailFailure(result.error);
    assert.equal(text.includes('owner@example.com'), false);
    assert.equal(text.includes('re_secret123'), false);
    assert.equal(text.includes('abc123'), false);
  }
  assert.equal(isEmailAccepted(result), false);
});

test('uses the local outbox only in development and never counts it as sent', async () => {
  let written: { dir: string; payload: any } | null = null;
  const writeOutbox = async (dir: string, payload: any) => {
    written = { dir, payload };
    return '/tmp/dev-outbox.json';
  };

  const devResult = await deliverEmail(emailOptions, {
    env: { NODE_ENV: 'development', NEXT_PUBLIC_APP_URL: 'http://localhost:3000' },
    logger: silentEmailLogger,
    writeOutbox,
  });

  assert.equal(devResult.success, true);
  if (devResult.success) {
    assert.equal(devResult.devOutbox, true);
    assert.equal((devResult as any).outboxFile, '/tmp/dev-outbox.json');
  }
  assert.equal(isEmailAccepted(devResult), false);
  const captured = written as { dir: string; payload: any } | null;
  assert.ok(captured);
  assert.equal(captured!.payload.subject, emailOptions.subject);
  assert.deepEqual(captured!.payload.to, [emailOptions.to]);

  const devConfig = resolveEmailConfig({ NODE_ENV: 'development' });
  assert.equal(devConfig.devOutbox, true);

  let prodWriteCalled = false;
  const prodResult = await deliverEmail(emailOptions, {
    env: {
      NODE_ENV: 'production',
      EMAIL_DEV_OUTBOX: 'true',
      NEXT_PUBLIC_APP_URL: 'https://zkr-ecommerce.vercel.app',
    },
    logger: silentEmailLogger,
    writeOutbox: async () => {
      prodWriteCalled = true;
      return '/tmp/should-not-exist.json';
    },
  });
  assert.equal(prodResult.success, false);
  if (!prodResult.success) assert.equal(prodResult.code, 'not_configured');
  assert.equal(prodWriteCalled, false);

  const vercelResult = await deliverEmail(emailOptions, {
    env: {
      NODE_ENV: 'development',
      VERCEL: '1',
      EMAIL_DEV_OUTBOX: 'true',
      NEXT_PUBLIC_APP_URL: 'https://zkr-ecommerce.vercel.app',
    },
    logger: silentEmailLogger,
    writeOutbox: async () => {
      prodWriteCalled = true;
      return '/tmp/should-not-exist.json';
    },
  });
  assert.equal(vercelResult.success, false);
  if (!vercelResult.success) assert.equal(vercelResult.code, 'not_configured');
  assert.equal(prodWriteCalled, false);
});

test('normalizes the public app URL for verification and reset links', () => {
  assert.equal(
    normalizeAppBaseUrl('https://zkr-ecommerce.vercel.app/'),
    'https://zkr-ecommerce.vercel.app'
  );
  assert.equal(normalizeAppBaseUrl('http://localhost:3000'), 'http://localhost:3000');
  assert.equal(normalizeAppBaseUrl(''), null);
  assert.equal(normalizeAppBaseUrl('zkr-ecommerce.vercel.app'), null);
  assert.equal(normalizeAppBaseUrl('ftp://example.com'), null);
});

// ---------------------------------------------------------------------------
// Admin fulfillment transitions and demo reservations
// ---------------------------------------------------------------------------

test('allows demo order fulfillment while keeping payment pending', () => {
  const demo = { status: 'PENDING', paymentStatus: 'PENDING', paymentMethod: 'demo' };
  assert.equal(validateAdminFulfillmentTransition(demo, 'PROCESSING').ok, true);
  assert.equal(
    validateAdminFulfillmentTransition(
      { ...demo, status: 'SHIPPED' },
      'DELIVERED'
    ).ok,
    true
  );
  assert.equal(
    validateAdminFulfillmentTransition(
      { status: 'PENDING', paymentStatus: 'PENDING', paymentMethod: 'card' },
      'PROCESSING'
    ).ok,
    false
  );
  assert.equal(
    validateAdminFulfillmentTransition(
      { ...demo, status: 'CANCELLED' },
      'PROCESSING'
    ).ok,
    false
  );
});

function createTransitionTx(order: Record<string, unknown>) {
  const calls: Array<{ table: string; args: any }> = [];
  return {
    calls,
    tx: {
      order: {
        findUnique: async () => order,
        updateMany: async (args: any) => {
          calls.push({ table: 'order', args });
          return { count: 1 };
        },
      },
      inventoryReservation: {
        updateMany: async (args: any) => {
          calls.push({ table: 'reservation', args });
          return { count: 1 };
        },
      },
      orderTransition: {
        create: async (args: any) => {
          calls.push({ table: 'transition', args });
          return {};
        },
      },
    },
  };
}

test('consumes demo reservations only when an order ships or is delivered', async () => {
  const now = new Date('2026-12-20T12:00:00.000Z');
  const base = {
    id: 'order-1',
    orderNumber: 'ZKR-TEST',
    status: 'PROCESSING',
    paymentStatus: 'PENDING',
    paymentMethod: 'demo',
  };

  const processing = createTransitionTx({ ...base, status: 'PENDING' });
  const pResult = await applyAdminFulfillmentTransition(processing.tx, {
    orderNumber: 'ZKR-TEST',
    nextStatus: 'PROCESSING',
    actorUserId: 'admin-1',
    actorRole: 'ADMIN',
    now,
  });
  assert.equal(pResult.ok, true);
  assert.equal(
    processing.calls.some((c) => c.table === 'reservation'),
    false
  );

  const shipping = createTransitionTx(base);
  const sResult = await applyAdminFulfillmentTransition(shipping.tx, {
    orderNumber: 'ZKR-TEST',
    nextStatus: 'SHIPPED',
    actorUserId: 'admin-1',
    actorRole: 'ADMIN',
    now,
  });
  assert.equal(sResult.ok, true);
  const reservationCall = shipping.calls.find((c) => c.table === 'reservation');
  assert.ok(reservationCall);
  assert.deepEqual(reservationCall!.args.where, {
    orderId: 'order-1',
    status: 'RESERVED',
  });
  assert.equal(reservationCall!.args.data.status, 'CONSUMED');
  assert.equal(reservationCall!.args.data.consumedAt, now);
});
