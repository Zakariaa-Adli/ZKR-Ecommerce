import {
  moneyToMinorUnits,
  normalizeCurrency,
} from './checkout-idempotency';
import type {
  CheckoutAttemptRecord,
  CheckoutOrderRecord,
  StripeCheckoutSession,
} from './checkout-types';

export type StripePaymentIntentShape = {
  id?: string | null;
  status?: string | null;
  amount?: number | null;
  amount_received?: number | null;
  currency?: string | null;
  livemode?: boolean | null;
  metadata?: Record<string, string> | null;
};

export type PaymentConfirmationOrder = CheckoutOrderRecord & {
  amountRefundedMinor?: number;
};

export type PaymentConfirmationAttempt = {
  id: string;
  stripeSessionId: string | null;
  amountMinor: number;
  currency: string;
  order: PaymentConfirmationOrder;
};

export type StrictVerificationInput = {
  session: StripeCheckoutSession | null | undefined;
  paymentIntent?: StripePaymentIntentShape | null;
  attempt: PaymentConfirmationAttempt;
  eventLivemode?: boolean | null;
  expectedLivemode: boolean;
};

export type VerificationResult =
  | { ok: true }
  | { ok: false; reason: string };

export type StripeModeConfigResult = {
  ok: boolean;
  expectedLivemode: boolean;
  reason?: string;
};

/**
 * Resolves the expected Stripe mode from an explicit setting. A live key or a
 * contradictory setting is treated as misconfiguration: callers must fail
 * closed and never guess from a key prefix.
 */
export function expectedStripeLivemodeWithConfig(
  options: { env?: NodeJS.ProcessEnv } = {}
): StripeModeConfigResult {
  const env = options.env ?? process.env;
  const rawMode = env.STRIPE_EXPECTED_MODE?.trim().toLowerCase();
  const secretKey = env.STRIPE_SECRET_KEY;
  const publishableKey = env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY;

  let expectedLivemode: boolean;
  if (rawMode === 'test') expectedLivemode = false;
  else if (rawMode === 'live') expectedLivemode = true;
  else {
    return { ok: false, expectedLivemode: false, reason: 'STRIPE_EXPECTED_MODE_MISSING_OR_INVALID' };
  }

  if (!secretKey) {
    return { ok: false, expectedLivemode, reason: 'STRIPE_SECRET_KEY_MISSING' };
  }

  const secretIsLive = secretKey.startsWith('sk_live_') || secretKey.startsWith('rk_live_');
  const secretIsTest = secretKey.startsWith('sk_test_') || secretKey.startsWith('rk_test_');
  const publishableIsLive = publishableKey?.startsWith('pk_live_') || publishableKey?.startsWith('rk_live_');
  const publishableIsTest = publishableKey?.startsWith('pk_test_') || publishableKey?.startsWith('rk_test_');

  if (secretKey && !secretIsLive && !secretIsTest) {
    return { ok: false, expectedLivemode, reason: 'STRIPE_SECRET_KEY_MODE_UNKNOWN' };
  }
  if (publishableKey && !publishableIsLive && !publishableIsTest) {
    return { ok: false, expectedLivemode, reason: 'STRIPE_PUBLISHABLE_KEY_MODE_UNKNOWN' };
  }
  if ((secretIsLive && !publishableIsLive) || (secretIsTest && !publishableIsTest)) {
    return { ok: false, expectedLivemode, reason: 'STRIPE_KEY_MODE_MISMATCH' };
  }
  if (publishableIsLive !== expectedLivemode) {
    return { ok: false, expectedLivemode, reason: 'STRIPE_MODE_SETTING_MISMATCH' };
  }
  return { ok: true, expectedLivemode };
}

export function expectedStripeLivemode(
  secretKey: string | undefined = process.env.STRIPE_SECRET_KEY
): boolean {
  return (
    typeof secretKey === 'string' &&
    (secretKey.startsWith('sk_live_') || secretKey.startsWith('rk_live_'))
  );
}

/**
 * Strict association check for a Checkout Session and its stored attempt/order.
 * This function does not decide payment success; it only proves the Session
 * belongs to this exact attempt, order, amount and currency.
 */
export function verifySessionAssociation(input: {
  session: StripeCheckoutSession | null | undefined;
  attempt: PaymentConfirmationAttempt;
  expectedLivemode: boolean;
  requireStoredSessionId?: boolean;
}): VerificationResult {
  const { session, attempt, expectedLivemode } = input;
  const order = attempt.order;

  if (!session || typeof session.id !== 'string' || !session.id) {
    return { ok: false, reason: 'SESSION_ID_MISSING' };
  }

  if (
    input.requireStoredSessionId &&
    attempt.stripeSessionId !== session.id
  ) {
    return { ok: false, reason: 'SESSION_STORED_ID_MISMATCH' };
  }

  if (attempt.stripeSessionId && attempt.stripeSessionId !== session.id) {
    return { ok: false, reason: 'SESSION_STORED_ID_MISMATCH' };
  }

  if (session.livemode !== expectedLivemode) {
    return { ok: false, reason: 'SESSION_LIVEMODE_MISMATCH' };
  }

  const metadata = session.metadata ?? null;
  if (!metadata || metadata.attemptId !== attempt.id) {
    return { ok: false, reason: 'SESSION_ATTEMPT_MISMATCH' };
  }

  if (metadata.orderDbId !== order.id) {
    return { ok: false, reason: 'SESSION_ORDER_DB_ID_MISMATCH' };
  }

  if (
    typeof metadata.orderNumber !== 'string' ||
    !metadata.orderNumber ||
    metadata.orderNumber !== order.orderNumber
  ) {
    return { ok: false, reason: 'SESSION_ORDER_MISMATCH' };
  }

  if (
    typeof metadata.orderId !== 'string' ||
    !metadata.orderId ||
    metadata.orderId !== order.orderNumber
  ) {
    return { ok: false, reason: 'SESSION_ORDER_MISMATCH' };
  }

  if (session.client_reference_id !== order.orderNumber) {
    return { ok: false, reason: 'SESSION_ORDER_REFERENCE_MISMATCH' };
  }

  if (
    typeof session.amount_total !== 'number' ||
    session.amount_total !== attempt.amountMinor
  ) {
    return { ok: false, reason: 'SESSION_AMOUNT_MISMATCH' };
  }

  if (
    typeof session.currency !== 'string' ||
    session.currency.toUpperCase() !== attempt.currency.toUpperCase()
  ) {
    return { ok: false, reason: 'SESSION_CURRENCY_MISMATCH' };
  }

  const orderMinor = moneyToMinorUnits(order.total);
  const orderCurrency = normalizeCurrency(order.currency);
  if (
    orderMinor === null ||
    orderMinor !== attempt.amountMinor ||
    orderCurrency === null ||
    orderCurrency !== attempt.currency.toUpperCase()
  ) {
    return { ok: false, reason: 'LOCAL_AMOUNT_CURRENCY_MISMATCH' };
  }

  return { ok: true };
}

/**
 * Strict preconditions for a PAID/CONFIRMED transition. Any failure must move
 * known records to review and must never change order payment state or stock.
 */
export function verifyPaymentConfirmation(
  input: StrictVerificationInput
): VerificationResult {
  const {
    session,
    paymentIntent,
    attempt,
    eventLivemode,
    expectedLivemode,
  } = input;

  if (
    eventLivemode !== undefined &&
    eventLivemode !== null &&
    eventLivemode !== expectedLivemode
  ) {
    return { ok: false, reason: 'EVENT_LIVEMODE_MISMATCH' };
  }

  const association = verifySessionAssociation({
    session,
    attempt,
    expectedLivemode,
  });
  if (!association.ok) return association;

  if (!session || session.payment_status !== 'paid') {
    return { ok: false, reason: 'SESSION_NOT_PAID' };
  }

  if (session.status !== 'complete') {
    return { ok: false, reason: 'SESSION_NOT_COMPLETE' };
  }

  const order = attempt.order;
  if (order.paymentStatus !== 'PENDING') {
    return { ok: false, reason: 'ORDER_NOT_PENDING' };
  }

  if (!['PENDING', 'CONFIRMED', 'PROCESSING'].includes(order.status)) {
    return { ok: false, reason: 'ORDER_CLOSED' };
  }

  if ((order.amountRefundedMinor ?? 0) > 0) {
    return { ok: false, reason: 'ORDER_HAS_REFUNDS' };
  }

  const rawPaymentIntent = (session as StripeCheckoutSession & {
    payment_intent?: unknown;
  }).payment_intent;
  const sessionPaymentIntentId =
    typeof rawPaymentIntent === 'string'
      ? rawPaymentIntent
      : rawPaymentIntent &&
          typeof rawPaymentIntent === 'object' &&
          typeof (rawPaymentIntent as { id?: unknown }).id === 'string'
        ? ((rawPaymentIntent as { id: string }).id)
        : null;

  if (!sessionPaymentIntentId) {
    return { ok: false, reason: 'PAYMENT_INTENT_ID_MISSING' };
  }

  if (!paymentIntent || paymentIntent.id !== sessionPaymentIntentId) {
    return { ok: false, reason: 'PAYMENT_INTENT_MISMATCH' };
  }

  if (paymentIntent.livemode !== expectedLivemode) {
    return { ok: false, reason: 'PAYMENT_INTENT_LIVEMODE_MISMATCH' };
  }

  if (paymentIntent.status !== 'succeeded') {
    return { ok: false, reason: 'PAYMENT_INTENT_NOT_SUCCEEDED' };
  }

  if (
    typeof paymentIntent.amount !== 'number' ||
    paymentIntent.amount !== attempt.amountMinor
  ) {
    return { ok: false, reason: 'PAYMENT_INTENT_AMOUNT_MISMATCH' };
  }

  if (
    typeof paymentIntent.amount_received !== 'number' ||
    paymentIntent.amount_received !== attempt.amountMinor
  ) {
    return { ok: false, reason: 'PAYMENT_INTENT_RECEIVED_AMOUNT_MISMATCH' };
  }

  if (
    typeof paymentIntent.currency !== 'string' ||
    paymentIntent.currency.toUpperCase() !== attempt.currency.toUpperCase()
  ) {
    return { ok: false, reason: 'PAYMENT_INTENT_CURRENCY_MISMATCH' };
  }

  const piMetadata = paymentIntent.metadata ?? null;
  if (!piMetadata || piMetadata.attemptId !== attempt.id) {
    return { ok: false, reason: 'PAYMENT_INTENT_ATTEMPT_MISMATCH' };
  }

  if (piMetadata.orderDbId !== order.id) {
    return { ok: false, reason: 'PAYMENT_INTENT_ORDER_DB_ID_MISMATCH' };
  }

  if (
    typeof piMetadata.orderNumber === 'string' &&
    piMetadata.orderNumber !== order.orderNumber
  ) {
    return { ok: false, reason: 'PAYMENT_INTENT_ORDER_MISMATCH' };
  }

  if (
    typeof piMetadata.orderId === 'string' &&
    piMetadata.orderId !== order.orderNumber
  ) {
    return { ok: false, reason: 'PAYMENT_INTENT_ORDER_MISMATCH' };
  }

  return { ok: true };
}

export function safeVerificationDiagnostics(
  eventId: string,
  reason: string,
  ids: {
    attemptId?: string | null;
    orderId?: string | null;
  } = {}
): Record<string, string> {
  return {
    eventId,
    reason: reason.slice(0, 120),
    ...(ids.attemptId ? { attemptId: ids.attemptId } : {}),
    ...(ids.orderId ? { orderId: ids.orderId } : {}),
  };
}
