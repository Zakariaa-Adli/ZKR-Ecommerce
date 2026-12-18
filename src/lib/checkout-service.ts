import { mergeLineItems, type LineInput } from './order-policy';
import { createStructuredLogger } from './structured-logger';
import {
  CHECKOUT_SESSION_TTL_MS,
  areAttemptAndOrderValuesConsistent,
  buildStripeCheckoutSessionParams,
  checkoutCartFingerprint,
  classifyStripeCreationFailure,
  deriveStripeIdempotencyKey,
  hasCheckoutPayloadConflict,
  isWithinStripeIdempotencyRetention,
  isValidCheckoutIdempotencyKey,
  sanitizeStripeFailure,
  verifyStripeSessionForAttempt,
} from './checkout-idempotency';
import { expectedStripeLivemodeWithConfig } from './payment-verification';
import {
  ActiveCheckoutConflictError,
  CheckoutRequestError,
  IdempotencyKeyConflictError,
  type CheckoutAttemptRecord,
  type CheckoutInput,
  type CheckoutLogger,
  type CheckoutRepository,
  type CheckoutResult,
  type StripeCheckoutAdapter,
  type StripeCheckoutSession,
} from './checkout-types';

export type CheckoutServiceDeps = {
  repository: CheckoutRepository;
  stripe: StripeCheckoutAdapter;
  appUrl: string;
  clock?: () => Date;
  logger?: CheckoutLogger;
};

const noopLogger: CheckoutLogger = {
  info() {},
  warn() {},
  error() {},
};

export const consoleCheckoutLogger: CheckoutLogger =
  createStructuredLogger();

function failed(
  statusCode: number,
  code: string,
  message: string,
  extra: Partial<Extract<CheckoutResult, { state: 'failed' }>> = {}
): CheckoutResult {
  return {
    state: 'failed',
    statusCode,
    code,
    message,
    ...extra,
  };
}

function review(
  attempt: CheckoutAttemptRecord,
  reason: string,
  message = 'Payment start needs review. Please check your orders before trying again.'
): CheckoutResult {
  return {
    state: 'review',
    statusCode: 409,
    code: 'needs_review',
    message,
    reason,
    attemptId: attempt.id,
    orderNumber: attempt.order.orderNumber,
  };
}

function errorCode(error: unknown): string {
  if (!error || typeof error !== 'object') return 'UnknownError';
  const record = error as { code?: unknown; name?: unknown };
  if (typeof record.code === 'string') return record.code;
  if (typeof record.name === 'string') return record.name;
  return 'UnknownError';
}

function isSessionUniqueConflict(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as { code?: unknown; meta?: { target?: unknown } };
  if (record.code !== 'P2002') return false;
  const target = record.meta?.target;
  if (Array.isArray(target)) {
    return target.some(
      (entry) => typeof entry === 'string' && entry.includes('stripeSessionId')
    );
  }
  return typeof target === 'string' && target.includes('stripeSessionId');
}

function isUniqueIdempotencyError(error: unknown): boolean {
  if (
    error instanceof IdempotencyKeyConflictError ||
    error instanceof ActiveCheckoutConflictError
  ) {
    return true;
  }
  if (!error || typeof error !== 'object') return false;

  const record = error as {
    code?: unknown;
    meta?: { target?: unknown };
  };
  if (record.code !== 'P2002') return false;

  const target = record.meta?.target;
  if (Array.isArray(target)) {
    return target.some(
      (entry) =>
        typeof entry === 'string' &&
        (entry.includes('idempotencyKey') || entry.includes('idempotency'))
    );
  }
  if (typeof target === 'string') {
    return target.includes('idempotencyKey') || target.includes('idempotency');
  }
  return false;
}

export async function executeCheckout(
  deps: CheckoutServiceDeps,
  input: CheckoutInput
): Promise<CheckoutResult> {
  const logger = deps.logger ?? noopLogger;
  const clock = deps.clock ?? (() => new Date());

  if (typeof input.userId !== 'string' || !input.userId) {
    return failed(401, 'unauthorized', 'You must be signed in to check out.');
  }

  if (!isValidCheckoutIdempotencyKey(input.idempotencyKey)) {
    return failed(
      400,
      'invalid_idempotency_key',
      'A valid checkout idempotency key is required.'
    );
  }

  const items = mergeLineItems(input.items);
  if (!items) {
    return failed(
      400,
      'invalid_items',
      'One or more cart items are invalid.'
    );
  }

  const shippingAddress = input.shippingAddress;
  const shippingRecord =
    shippingAddress &&
    typeof shippingAddress === 'object' &&
    !Array.isArray(shippingAddress)
      ? (shippingAddress as Record<string, unknown>)
      : null;
  const validAddressPart = (key: string, max: number) => {
    const value = shippingRecord?.[key];
    return typeof value === 'string' && value.trim().length > 0 && value.length <= max;
  };
  if (
    !shippingRecord ||
    !validAddressPart('address', 300) ||
    !validAddressPart('city', 120) ||
    !validAddressPart('postalCode', 32)
  ) {
    return failed(
      400,
      'invalid_shipping_address',
      'A complete shipping address is required.'
    );
  }

  const normalizedShipping = shippingRecord;
  const paymentMethod =
    typeof input.paymentMethod === 'string' && input.paymentMethod
      ? input.paymentMethod
      : 'card';

  // Fail closed before creating an order, reserving stock or making any
  // Stripe request. A missing, unknown or contradictory mode setting must
  // never reach the provider.
  const modeConfig = expectedStripeLivemodeWithConfig();
  if (!modeConfig.ok) {
    logger.warn('checkout.stripe_mode_invalid', {
      reason: `STRIPE_MODE_CONFIG_${modeConfig.reason ?? 'INVALID'}`,
    });
    return failed(
      503,
      'stripe_mode_invalid',
      'Payment is temporarily unavailable. Please try again later.'
    );
  }

  const intent = {
    items,
    shippingAddress: normalizedShipping,
    paymentMethod,
  };

  let attempt: CheckoutAttemptRecord | null;

  try {
    attempt = await deps.repository.findAttemptByKey(
      input.userId,
      input.idempotencyKey
    );
  } catch (error) {
    logger.error('checkout.attempt_lookup_failed', {
      errorCode: errorCode(error),
    });
    return failed(500, 'database_error', 'Checkout failed. Please try again.');
  }

  if (attempt) {
    return handleExistingAttempt(deps, attempt, intent, logger);
  }

  try {
    attempt = await deps.repository.createAttemptWithOrder({
      userId: input.userId,
      idempotencyKey: input.idempotencyKey,
      cartFingerprint: checkoutCartFingerprint(items),
      items,
      shippingAddress: normalizedShipping,
      paymentMethod,
      plannedExpiresAt: new Date(
        clock().getTime() + CHECKOUT_SESSION_TTL_MS
      ),
    });
  } catch (error) {
    if (isUniqueIdempotencyError(error)) {
      // Another concurrent request won the unique constraint. It may have
      // created the attempt and rolled back its own transaction only if it
      // lost; reload and follow the existing-attempt path.
      let existing: CheckoutAttemptRecord | null = null;
      try {
        existing = await deps.repository.findAttemptByKey(
          input.userId,
          input.idempotencyKey
        );
        if (!existing) {
          existing = await deps.repository.findActiveAttemptByCart(
            input.userId,
            checkoutCartFingerprint(items)
          );
        }
      } catch (lookupError) {
        logger.error('checkout.attempt_reload_failed', {
          errorCode: errorCode(lookupError),
        });
        return failed(
          500,
          'database_error',
          'Checkout failed. Please try again.'
        );
      }

      if (existing) {
        return handleExistingAttempt(deps, existing, intent, logger);
      }

      logger.warn('checkout.idempotency_conflict_without_row');
      return failed(
        409,
        'idempotency_conflict',
        'This checkout is already being processed. Reload and check your orders.'
      );
    }

    if (error instanceof CheckoutRequestError) {
      logger.warn('checkout.order_creation_rejected', {
        errorCode: error.code,
        statusCode: error.statusCode,
      });
      return failed(error.statusCode, error.code, error.message);
    }

    logger.error('checkout.order_creation_failed', {
      errorCode: errorCode(error),
    });
    return failed(500, 'database_error', 'Checkout failed. Please try again.');
  }

  logger.info('checkout.attempt_created', {
    attemptId: attempt.id,
    orderNumber: attempt.order.orderNumber,
    amountMinor: attempt.amountMinor,
    currency: attempt.currency,
  });

  return handleCreatingAttempt(deps, attempt, logger, clock);
}

async function handleExistingAttempt(
  deps: CheckoutServiceDeps,
  attempt: CheckoutAttemptRecord,
  intent: {
    items: LineInput[];
    shippingAddress: Record<string, unknown>;
    paymentMethod: string;
  },
  logger: CheckoutLogger
): Promise<CheckoutResult> {
  if (hasCheckoutPayloadConflict(attempt, intent)) {
    logger.warn('checkout.idempotency_payload_conflict', {
      attemptId: attempt.id,
      orderNumber: attempt.order.orderNumber,
    });
    return failed(
      409,
      'idempotency_conflict',
      'This checkout key was already used with different checkout details.',
      {
        attemptId: attempt.id,
        orderNumber: attempt.order.orderNumber,
      }
    );
  }

  switch (attempt.status) {
    case 'OPEN': {
      if (attempt.stripeSessionUrl) {
        logger.info('checkout.session_reused', {
          attemptId: attempt.id,
          orderNumber: attempt.order.orderNumber,
        });
        return {
          state: 'open',
          statusCode: 200,
          url: attempt.stripeSessionUrl,
          orderNumber: attempt.order.orderNumber,
          attemptId: attempt.id,
          reused: true,
        };
      }

      if (attempt.stripeSessionId) {
        return recoverKnownSession(deps, attempt, logger);
      }

      await flagReview(
        deps,
        attempt,
        'OPEN_ATTEMPT_MISSING_SESSION_LINK',
        logger
      );
      return review(attempt, 'OPEN_ATTEMPT_MISSING_SESSION_LINK');
    }

    case 'PAID':
      return {
        state: 'paid',
        statusCode: 200,
        orderNumber: attempt.order.orderNumber,
        attemptId: attempt.id,
      };

    case 'EXPIRED':
    case 'FAILED':
    case 'CANCELLED':
      return {
        state: 'terminal',
        statusCode: 409,
        status: attempt.status,
        code: `attempt_${attempt.status.toLowerCase()}`,
        message:
          'This checkout attempt has ended. Start a new checkout to try again.',
        attemptId: attempt.id,
        orderNumber: attempt.order.orderNumber,
      };

    case 'CREATING':
      return handleCreatingAttempt(
        deps,
        attempt,
        logger,
        deps.clock ?? (() => new Date())
      );
  }
}

async function handleCreatingAttempt(
  deps: CheckoutServiceDeps,
  attempt: CheckoutAttemptRecord,
  logger: CheckoutLogger,
  clock: () => Date
): Promise<CheckoutResult> {
  if (attempt.order.paymentStatus === 'PAID') {
    return {
      state: 'paid',
      statusCode: 200,
      orderNumber: attempt.order.orderNumber,
      attemptId: attempt.id,
    };
  }

  if (
    ['FAILED', 'CANCELLED', 'REFUNDED'].includes(attempt.order.status) ||
    attempt.order.paymentStatus === 'FAILED' ||
    attempt.order.paymentStatus === 'REFUNDED'
  ) {
    const reason = 'ORDER_CLOSED_BEFORE_SESSION_PERSISTED';
    await flagReview(deps, attempt, reason, logger);
    return review(attempt, reason);
  }

  if (attempt.stripeSessionId) {
    return recoverKnownSession(deps, attempt, logger);
  }

  const now = clock();
  if (!isWithinStripeIdempotencyRetention(attempt.createdAt, now)) {
    return reconcileAfterRetention(deps, attempt, logger, clock);
  }

  return createStripeSession(deps, attempt, logger);
}

async function createStripeSession(
  deps: CheckoutServiceDeps,
  attempt: CheckoutAttemptRecord,
  logger: CheckoutLogger
): Promise<CheckoutResult> {
  const initialMode = expectedStripeLivemodeWithConfig();
  if (!initialMode.ok) {
    const reason = `STRIPE_MODE_CONFIG_${initialMode.reason ?? 'INVALID'}`;
    await flagReview(deps, attempt, reason, logger);
    return review(attempt, reason);
  }

  if (!areAttemptAndOrderValuesConsistent(attempt)) {
    const reason = 'ATTEMPT_ORDER_AMOUNT_CURRENCY_MISMATCH';
    await flagReview(deps, attempt, reason, logger);
    return review(attempt, reason);
  }

  const params = buildStripeCheckoutSessionParams({
    attempt,
    order: attempt.order,
    appUrl: deps.appUrl,
  });
  const stripeIdempotencyKey = deriveStripeIdempotencyKey(attempt.id);

  let session: StripeCheckoutSession;
  try {
    session = await deps.stripe.createSession(params, {
      idempotencyKey: stripeIdempotencyKey,
    });
  } catch (error) {
    const classification = classifyStripeCreationFailure(error);
    const safe = sanitizeStripeFailure(error);

    if (classification.kind === 'definitive') {
      // A definitive Stripe rejection proves no Session was created. Release
      // the order, restore stock and mark the attempt terminal in one
      // transaction. On any failure the attempt stays retryable and the order
      // stays untouched; never mark terminal if release failed.
      let atomicResult: { released: boolean; attemptUpdated: boolean };
      try {
        atomicResult = await deps.repository.failAttemptAndReleaseOrder(
          attempt.id,
          attempt.order.orderNumber,
          {
            failureCode: classification.code,
            lastError: safe.lastError,
          }
        );
      } catch (releaseError) {
        logger.error('checkout.release_failed', {
          attemptId: attempt.id,
          orderNumber: attempt.order.orderNumber,
          errorCode: errorCode(releaseError),
        });
        await recordAttemptErrorSafe(
          deps,
          attempt.id,
          { lastError: safe.lastError },
          logger
        );
        return {
          state: 'creating',
          statusCode: 503,
          retryable: true,
          code: 'release_failed',
          message:
            'We could not finish closing the unpaid checkout. Retry from this checkout page; do not start a new payment yet.',
          attemptId: attempt.id,
          orderNumber: attempt.order.orderNumber,
        };
      }

      if (!atomicResult.released || !atomicResult.attemptUpdated) {
        const fresh = await deps.repository
          .findAttemptById(attempt.id)
          .catch(() => null);

        if (
          fresh &&
          fresh.status === 'FAILED' &&
          fresh.order.status === 'FAILED'
        ) {
          logger.warn('checkout.stripe_rejected', {
            attemptId: attempt.id,
            orderNumber: attempt.order.orderNumber,
            failureCode: classification.code,
          });
          return failed(
            502,
            'stripe_rejected',
            'Could not start payment. Please try again.',
            {
              attemptId: attempt.id,
              orderNumber: attempt.order.orderNumber,
              retryable: false,
            }
          );
        }

        const reason = 'RELEASE_AND_ATTEMPT_STATE_INCONSISTENT';
        await flagReview(deps, fresh ?? attempt, reason, logger);
        return review(fresh ?? attempt, reason);
      }

      logger.warn('checkout.stripe_rejected', {
        attemptId: attempt.id,
        orderNumber: attempt.order.orderNumber,
        failureCode: classification.code,
      });
      return failed(
        502,
        'stripe_rejected',
        'Could not start payment. Please try again.',
        {
          attemptId: attempt.id,
          orderNumber: attempt.order.orderNumber,
          retryable: false,
        }
      );
    }

    if (classification.kind === 'review') {
      await recordAttemptErrorSafe(deps, attempt.id, {
        lastError: safe.lastError,
        needsReview: true,
        needsReviewReason: 'STRIPE_IDEMPOTENCY_CONFLICT',
      }, logger);
      await flagOrderReviewSafe(
        deps,
        attempt.order.id,
        'STRIPE_IDEMPOTENCY_CONFLICT',
        logger
      );
      return review(attempt, 'STRIPE_IDEMPOTENCY_CONFLICT');
    }

    // Uncertain: Stripe may have created a Session. Keep CREATING, preserve
    // diagnostics and never release stock or create a new attempt.
    await recordAttemptErrorSafe(deps, attempt.id, {
      lastError: safe.lastError,
    }, logger);
    logger.warn('checkout.stripe_uncertain', {
      attemptId: attempt.id,
      orderNumber: attempt.order.orderNumber,
      failureCode: classification.code,
    });
    return {
      state: 'creating',
      statusCode: 202,
      retryable: true,
      code: classification.code,
      message:
        'We could not confirm payment start. Retry from this checkout page; do not start a new payment yet.',
      attemptId: attempt.id,
      orderNumber: attempt.order.orderNumber,
    };
  }

  const stripeMode = expectedStripeLivemodeWithConfig();
  if (!stripeMode.ok) {
    const reason = `STRIPE_MODE_CONFIG_${stripeMode.reason ?? 'INVALID'}`;
    await flagReview(deps, attempt, reason, logger);
    return review(attempt, reason);
  }

  const verification = verifyStripeSessionForAttempt(
    session,
    attempt,
    attempt.order,
    stripeMode.expectedLivemode
  );
  if (!verification.ok) {
    const reason = `SESSION_VERIFICATION_${verification.reason}`;
    await flagReview(deps, attempt, reason, logger);
    return review(attempt, reason);
  }

  if (!session.url) {
    const reason = 'SESSION_URL_MISSING';
    await flagReview(deps, attempt, reason, logger);
    return review(attempt, reason);
  }

  const expiresAt =
    typeof session.expires_at === 'number'
      ? new Date(session.expires_at * 1000)
      : attempt.expiresAt;

  let promoted: boolean;
  try {
    promoted = await deps.repository.promoteAttemptToOpen(attempt.id, {
      id: session.id,
      url: session.url,
      expiresAt,
    });
  } catch (error) {
    if (isSessionUniqueConflict(error)) {
      const reason = 'STRIPE_SESSION_ALREADY_LINKED';
      await flagReview(deps, attempt, reason, logger);
      return review(attempt, reason);
    }
    // Stripe created a Session, but the database write failed. Never release
    // stock. The attempt remains recoverable; retry uses the same key.
    logger.error('checkout.session_persist_failed', {
      attemptId: attempt.id,
      orderNumber: attempt.order.orderNumber,
      errorCode: errorCode(error),
    });
    return {
      state: 'creating',
      statusCode: 503,
      retryable: true,
      code: 'session_persist_failed',
      message:
        'Payment start is being confirmed. Retry from this checkout page; do not start a new payment yet.',
      attemptId: attempt.id,
      orderNumber: attempt.order.orderNumber,
    };
  }

  if (!promoted) {
    let fresh: CheckoutAttemptRecord | null = null;
    try {
      fresh = await deps.repository.findAttemptById(attempt.id);
    } catch (error) {
      logger.error('checkout.session_persist_reload_failed', {
        attemptId: attempt.id,
        orderNumber: attempt.order.orderNumber,
        errorCode: errorCode(error),
      });
      return {
        state: 'creating',
        statusCode: 503,
        retryable: true,
        code: 'session_persist_uncertain',
        message:
          'Payment start is being confirmed. Retry from this checkout page; do not start a new payment yet.',
        attemptId: attempt.id,
        orderNumber: attempt.order.orderNumber,
      };
    }

    if (
      fresh &&
      fresh.stripeSessionId === session.id &&
      fresh.stripeSessionUrl &&
      fresh.status === 'OPEN'
    ) {
      return {
        state: 'open',
        statusCode: 200,
        url: fresh.stripeSessionUrl,
        orderNumber: fresh.order.orderNumber,
        attemptId: fresh.id,
        reused: true,
      };
    }

    const reason = 'STRIPE_SESSION_LINK_CONFLICT';
    await flagReview(deps, fresh ?? attempt, reason, logger);
    return review(fresh ?? attempt, reason);
  }

  logger.info('checkout.session_opened', {
    attemptId: attempt.id,
    orderNumber: attempt.order.orderNumber,
  });

  return {
    state: 'open',
    statusCode: 200,
    url: session.url,
    orderNumber: attempt.order.orderNumber,
    attemptId: attempt.id,
    reused: false,
  };
}

async function recoverKnownSession(
  deps: CheckoutServiceDeps,
  attempt: CheckoutAttemptRecord,
  logger: CheckoutLogger
): Promise<CheckoutResult> {
  const sessionId = attempt.stripeSessionId;
  if (!sessionId) {
    const reason = 'SESSION_ID_MISSING';
    await flagReview(deps, attempt, reason, logger);
    return review(attempt, reason);
  }

  const initialMode = expectedStripeLivemodeWithConfig();
  if (!initialMode.ok) {
    const reason = `STRIPE_MODE_CONFIG_${initialMode.reason ?? 'INVALID'}`;
    await flagReview(deps, attempt, reason, logger);
    return review(attempt, reason);
  }

  let session: StripeCheckoutSession;
  try {
    session = await deps.stripe.retrieveSession(sessionId);
  } catch (error) {
    const classification = classifyStripeCreationFailure(error);
    const safe = sanitizeStripeFailure(error);

    if (
      classification.kind === 'definitive' ||
      classification.kind === 'review'
    ) {
      // A permanent missing or invalid Session must stop blind retries. Keep
      // stock reserved, never mark PAID from a failed lookup, and move the
      // attempt/order into explicit review.
      const reason = `SESSION_RETRIEVE_${classification.code}`;
      await recordAttemptErrorSafe(
        deps,
        attempt.id,
        {
          lastError: safe.lastError,
          needsReview: true,
          needsReviewReason: reason,
        },
        logger
      );
      await flagOrderReviewSafe(deps, attempt.order.id, reason, logger);
      logger.warn('checkout.session_retrieve_review', {
        attemptId: attempt.id,
        orderNumber: attempt.order.orderNumber,
        failureCode: classification.code,
      });
      return review(attempt, reason);
    }

    await recordAttemptErrorSafe(deps, attempt.id, {
      lastError: safe.lastError,
    }, logger);
    logger.warn('checkout.session_retrieve_uncertain', {
      attemptId: attempt.id,
      orderNumber: attempt.order.orderNumber,
      failureCode: safe.code,
    });
    return {
      state: 'creating',
      statusCode: 503,
      retryable: true,
      code: 'session_retrieve_failed',
      message:
        'Payment start is being confirmed. Retry from this checkout page; do not start a new payment yet.',
      attemptId: attempt.id,
      orderNumber: attempt.order.orderNumber,
    };
  }

  const stripeMode = expectedStripeLivemodeWithConfig();
  if (!stripeMode.ok) {
    const reason = `STRIPE_MODE_CONFIG_${stripeMode.reason ?? 'INVALID'}`;
    await flagReview(deps, attempt, reason, logger);
    return review(attempt, reason);
  }

  const verification = verifyStripeSessionForAttempt(
    session,
    attempt,
    attempt.order,
    stripeMode.expectedLivemode
  );
  if (!verification.ok) {
    const reason = `SESSION_VERIFICATION_${verification.reason}`;
    await flagReview(deps, attempt, reason, logger);
    return review(attempt, reason);
  }

  // Never mark a payment as PAID here; M3 owns verified payment transitions.
  if (session.payment_status === 'paid') {
    return {
      state: 'processing',
      statusCode: 202,
      orderNumber: attempt.order.orderNumber,
      attemptId: attempt.id,
      message:
        'Payment is being confirmed. Check your orders for the latest status.',
    };
  }

  if (session.status === 'expired') {
    let atomicResult: { released: boolean; attemptUpdated: boolean };
    try {
      atomicResult = await deps.repository.expireAttemptAndReleaseOrder(
        attempt.id,
        attempt.order.orderNumber,
        sessionId
      );
    } catch (error) {
      logger.error('checkout.expired_release_failed', {
        attemptId: attempt.id,
        orderNumber: attempt.order.orderNumber,
        errorCode: errorCode(error),
      });
      await recordAttemptErrorSafe(
        deps,
        attempt.id,
        { lastError: 'expired_release_failed' },
        logger
      );
      return {
        state: 'creating',
        statusCode: 503,
        retryable: true,
        code: 'release_failed',
        message:
          'We could not finish closing the expired checkout. Retry from this checkout page; do not start a new payment yet.',
        attemptId: attempt.id,
        orderNumber: attempt.order.orderNumber,
      };
    }

    if (atomicResult.released && atomicResult.attemptUpdated) {
      return {
        state: 'terminal',
        statusCode: 409,
        status: 'EXPIRED',
        code: 'attempt_expired',
        message: 'This checkout session has expired. Start a new checkout to try again.',
        attemptId: attempt.id,
        orderNumber: attempt.order.orderNumber,
      };
    }

    const fresh = await deps.repository
      .findAttemptById(attempt.id)
      .catch(() => null);
    if (
      fresh &&
      fresh.status === 'EXPIRED' &&
      fresh.order.status === 'FAILED'
    ) {
      return {
        state: 'terminal',
        statusCode: 409,
        status: 'EXPIRED',
        code: 'attempt_expired',
        message: 'This checkout session has expired. Start a new checkout to try again.',
        attemptId: attempt.id,
        orderNumber: attempt.order.orderNumber,
      };
    }

    const reason = 'RELEASE_AND_ATTEMPT_STATE_INCONSISTENT';
    await flagReview(deps, fresh ?? attempt, reason, logger);
    return review(fresh ?? attempt, reason);
  }

  if (session.status === 'open') {
    if (!session.url) {
      const reason = 'SESSION_URL_MISSING';
      await flagReview(deps, attempt, reason, logger);
      return review(attempt, reason);
    }

    const expiresAt =
      typeof session.expires_at === 'number'
        ? new Date(session.expires_at * 1000)
        : attempt.expiresAt;

    let promoted: boolean;
    try {
      promoted = await deps.repository.promoteAttemptToOpen(attempt.id, {
        id: session.id,
        url: session.url,
        expiresAt,
      });
    } catch (error) {
      if (isSessionUniqueConflict(error)) {
        const reason = 'STRIPE_SESSION_ALREADY_LINKED';
        await flagReview(deps, attempt, reason, logger);
        return review(attempt, reason);
      }
      logger.error('checkout.session_persist_failed', {
        attemptId: attempt.id,
        orderNumber: attempt.order.orderNumber,
        errorCode: errorCode(error),
      });
      return {
        state: 'creating',
        statusCode: 503,
        retryable: true,
        code: 'session_persist_failed',
        message:
          'Payment start is being confirmed. Retry from this checkout page; do not start a new payment yet.',
        attemptId: attempt.id,
        orderNumber: attempt.order.orderNumber,
      };
    }

    if (!promoted) {
      const fresh = await deps.repository
        .findAttemptById(attempt.id)
        .catch(() => null);
      if (
        fresh &&
        fresh.stripeSessionId === session.id &&
        fresh.stripeSessionUrl &&
        fresh.status === 'OPEN'
      ) {
        return {
          state: 'open',
          statusCode: 200,
          url: fresh.stripeSessionUrl,
          orderNumber: fresh.order.orderNumber,
          attemptId: fresh.id,
          reused: true,
        };
      }
      const reason = 'STRIPE_SESSION_LINK_CONFLICT';
      await flagReview(deps, fresh ?? attempt, reason, logger);
      return review(fresh ?? attempt, reason);
    }

    return {
      state: 'open',
      statusCode: 200,
      url: session.url,
      orderNumber: attempt.order.orderNumber,
      attemptId: attempt.id,
      reused: true,
    };
  }

  return {
    state: 'processing',
    statusCode: 202,
    orderNumber: attempt.order.orderNumber,
    attemptId: attempt.id,
    message:
      'Payment is processing. Check your orders for the latest status.',
  };
}

async function reconcileAfterRetention(
  deps: CheckoutServiceDeps,
  attempt: CheckoutAttemptRecord,
  logger: CheckoutLogger,
  clock: () => Date
): Promise<CheckoutResult> {
  const initialMode = expectedStripeLivemodeWithConfig();
  if (!initialMode.ok) {
    const reason = `STRIPE_MODE_CONFIG_${initialMode.reason ?? 'INVALID'}`;
    await flagReview(deps, attempt, reason, logger);
    return review(attempt, reason);
  }

  let sessions: StripeCheckoutSession[] = [];

  try {
    sessions = await deps.stripe.findSessionsForAttempt({
      attemptId: attempt.id,
      orderNumber: attempt.order.orderNumber,
      createdAt: attempt.createdAt,
      now: clock(),
    });
  } catch (error) {
    const safe = sanitizeStripeFailure(error);
    const reason = 'STRIPE_LOOKUP_UNCERTAIN_AFTER_RETENTION';
    await recordAttemptErrorSafe(deps, attempt.id, {
      lastError: safe.lastError,
      needsReview: true,
      needsReviewReason: reason,
    }, logger);
    await flagOrderReviewSafe(deps, attempt.order.id, reason, logger);
    logger.warn('checkout.post_retention_lookup_failed', {
      attemptId: attempt.id,
      orderNumber: attempt.order.orderNumber,
      failureCode: safe.code,
    });
    return review(attempt, reason);
  }

  const matching = sessions.filter(
    (session) => session.metadata?.attemptId === attempt.id
  );

  if (matching.length === 0) {
    // The idempotency key may have been pruned. Never call sessions.create
    // again with that old key and never create a new Session automatically.
    const reason = 'ATTEMPT_CREATION_UNCONFIRMED_AFTER_RETENTION';
    await recordAttemptErrorSafe(deps, attempt.id, {
      lastError: 'retention_window_expired_no_session_found',
      needsReview: true,
      needsReviewReason: reason,
    }, logger);
    await flagOrderReviewSafe(deps, attempt.order.id, reason, logger);
    logger.warn('checkout.post_retention_no_session', {
      attemptId: attempt.id,
      orderNumber: attempt.order.orderNumber,
    });
    return review(attempt, reason);
  }

  if (matching.length > 1) {
    const reason = 'MULTIPLE_STRIPE_SESSIONS_FOUND';
    await recordAttemptErrorSafe(deps, attempt.id, {
      lastError: reason,
      needsReview: true,
      needsReviewReason: reason,
    }, logger);
    await flagOrderReviewSafe(deps, attempt.order.id, reason, logger);
    return review(attempt, reason);
  }

  const session = matching[0];
  const stripeMode = expectedStripeLivemodeWithConfig();
  if (!stripeMode.ok) {
    const reason = `STRIPE_MODE_CONFIG_${stripeMode.reason ?? 'INVALID'}`;
    await flagReview(deps, attempt, reason, logger);
    return review(attempt, reason);
  }

  const verification = verifyStripeSessionForAttempt(
    session,
    attempt,
    attempt.order,
    stripeMode.expectedLivemode
  );
  if (!verification.ok) {
    const reason = `SESSION_VERIFICATION_${verification.reason}`;
    await flagReview(deps, attempt, reason, logger);
    return review(attempt, reason);
  }

  if (session.payment_status === 'paid' || session.status === 'complete') {
    const reason = 'EXISTING_SESSION_REQUIRES_PAYMENT_VERIFICATION';
    await recordAttemptErrorSafe(deps, attempt.id, {
      lastError: reason,
      needsReview: true,
      needsReviewReason: reason,
    }, logger);
    await flagOrderReviewSafe(deps, attempt.order.id, reason, logger);
    return review(attempt, reason);
  }

  if (session.status === 'expired') {
    const reason = 'EXISTING_SESSION_EXPIRED_AFTER_RETENTION';
    await recordAttemptErrorSafe(deps, attempt.id, {
      lastError: reason,
      needsReview: true,
      needsReviewReason: reason,
    }, logger);
    await flagOrderReviewSafe(deps, attempt.order.id, reason, logger);
    return review(attempt, reason);
  }

  if (session.status === 'open') {
    if (!session.url) {
      const reason = 'SESSION_URL_MISSING';
      await flagReview(deps, attempt, reason, logger);
      return review(attempt, reason);
    }

    const expiresAt =
      typeof session.expires_at === 'number'
        ? new Date(session.expires_at * 1000)
        : attempt.expiresAt;

    let promoted: boolean;
    try {
      promoted = await deps.repository.promoteAttemptToOpen(attempt.id, {
        id: session.id,
        url: session.url,
        expiresAt,
      });
    } catch (error) {
      if (isSessionUniqueConflict(error)) {
        const reason = 'STRIPE_SESSION_ALREADY_LINKED';
        await flagReview(deps, attempt, reason, logger);
        return review(attempt, reason);
      }
      logger.error('checkout.session_persist_failed', {
        attemptId: attempt.id,
        orderNumber: attempt.order.orderNumber,
        errorCode: errorCode(error),
      });
      return {
        state: 'creating',
        statusCode: 503,
        retryable: true,
        code: 'session_persist_failed',
        message:
          'Payment start is being confirmed. Retry from this checkout page; do not start a new payment yet.',
        attemptId: attempt.id,
        orderNumber: attempt.order.orderNumber,
      };
    }

    if (promoted) {
      return {
        state: 'open',
        statusCode: 200,
        url: session.url,
        orderNumber: attempt.order.orderNumber,
        attemptId: attempt.id,
        reused: true,
      };
    }

    const fresh = await deps.repository
      .findAttemptById(attempt.id)
      .catch(() => null);
    if (
      fresh &&
      fresh.stripeSessionId === session.id &&
      fresh.stripeSessionUrl &&
      fresh.status === 'OPEN'
    ) {
      return {
        state: 'open',
        statusCode: 200,
        url: fresh.stripeSessionUrl,
        orderNumber: fresh.order.orderNumber,
        attemptId: fresh.id,
        reused: true,
      };
    }

    const reason = 'STRIPE_SESSION_LINK_CONFLICT';
    await flagReview(deps, fresh ?? attempt, reason, logger);
    return review(fresh ?? attempt, reason);
  }

  const reason = 'EXISTING_SESSION_REVIEW_REQUIRED';
  await recordAttemptErrorSafe(deps, attempt.id, {
    lastError: reason,
    needsReview: true,
    needsReviewReason: reason,
  }, logger);
  await flagOrderReviewSafe(deps, attempt.order.id, reason, logger);
  return review(attempt, reason);
}

async function recordAttemptErrorSafe(
  deps: CheckoutServiceDeps,
  attemptId: string,
  data: {
    lastError: string;
    needsReview?: boolean;
    needsReviewReason?: string | null;
  },
  logger: CheckoutLogger
): Promise<void> {
  try {
    await deps.repository.recordAttemptError(attemptId, data);
  } catch (error) {
    logger.error('checkout.record_attempt_error_failed', {
      attemptId,
      errorCode: errorCode(error),
    });
  }
}

async function flagOrderReviewSafe(
  deps: CheckoutServiceDeps,
  orderId: string,
  reason: string,
  logger: CheckoutLogger
): Promise<void> {
  try {
    await deps.repository.flagOrderNeedsReview(orderId, reason);
  } catch (error) {
    logger.error('checkout.flag_order_review_failed', {
      orderId,
      errorCode: errorCode(error),
    });
  }
}

async function flagReview(
  deps: CheckoutServiceDeps,
  attempt: CheckoutAttemptRecord,
  reason: string,
  logger: CheckoutLogger
): Promise<void> {
  await recordAttemptErrorSafe(deps, attempt.id, {
    lastError: reason,
    needsReview: true,
    needsReviewReason: reason,
  }, logger);
  await flagOrderReviewSafe(deps, attempt.order.id, reason, logger);
  logger.warn('checkout.needs_review', {
    attemptId: attempt.id,
    orderNumber: attempt.order.orderNumber,
    reason,
  });
}
