import Stripe from 'stripe';
import type {
  StripeCheckoutAdapter,
  StripeCheckoutSession,
} from './checkout-types';
import { getStripeSessionLookupWindow } from './checkout-idempotency';
import type {
  PaymentWebhookStripeAdapter,
} from './payment-webhook';
import type {
  StripePaymentIntentShape,
} from './payment-verification';
import type {
  RefundStripeAdapter,
  VerifiedRefundShape,
} from './refund-service';

const MAX_SESSION_LOOKUP_PAGES = 5;
const SESSION_LOOKUP_PAGE_SIZE = 100;

export const stripe = new Stripe(process.env.STRIPE_SECRET_KEY || '', {
  apiVersion: '2024-04-10',
  typescript: true,
  // Bounded network behavior. Checkout Session creation is only retried by the
  // SDK with a stable idempotency key derived from the PaymentAttempt.
  timeout: 15000,
  maxNetworkRetries: 2,
});

function mapSession(
  session: Stripe.Checkout.Session
): StripeCheckoutSession {
  return {
    id: session.id,
    url: session.url ?? null,
    status: session.status ?? null,
    payment_status: session.payment_status ?? null,
    expires_at: session.expires_at ?? null,
    amount_total: session.amount_total ?? null,
    currency: session.currency ?? null,
    metadata:
      (session.metadata as Record<string, string> | null | undefined) ?? null,
    client_reference_id: session.client_reference_id ?? null,
    payment_intent:
      typeof session.payment_intent === 'string'
        ? session.payment_intent
        : session.payment_intent?.id ?? null,
    livemode: session.livemode,
  };
}

export const stripeCheckoutAdapter: StripeCheckoutAdapter = {
  async createSession(params, options) {
    // The deterministic attempt-derived key is the provider-level safeguard.
    // The PaymentAttempt row and its unique constraints are authoritative.
    const session = await stripe.checkout.sessions.create(
      params as unknown as Stripe.Checkout.SessionCreateParams,
      { idempotencyKey: options.idempotencyKey }
    );
    return mapSession(session);
  },

  async retrieveSession(sessionId) {
    const session = await stripe.checkout.sessions.retrieve(sessionId);
    return mapSession(session);
  },

  async findSessionsForAttempt(input) {
    // Stripe does not provide lookup by idempotency key. Reconcile only by a
    // bounded, rate-limited listing in the attempt's retention window and match
    // the attempt metadata written at creation time. An explicit page cap
    // keeps the wider post-retention scan bounded.
    const window = getStripeSessionLookupWindow(
      input.createdAt,
      input.now
    );
    const matches: StripeCheckoutSession[] = [];
    let startingAfter: string | undefined;

    for (let page = 0; page < MAX_SESSION_LOOKUP_PAGES; page += 1) {
      const list = await stripe.checkout.sessions.list({
        created: window,
        limit: SESSION_LOOKUP_PAGE_SIZE,
        ...(startingAfter ? { starting_after: startingAfter } : {}),
      });

      for (const session of list.data) {
        if (session.metadata?.attemptId === input.attemptId) {
          matches.push(mapSession(session));
        }
      }

      if (!list.has_more || list.data.length === 0) break;
      startingAfter = list.data[list.data.length - 1].id;
    }

    return matches;
  },
};

export async function retrieveCheckoutSession(sessionId: string) {
  return stripe.checkout.sessions.retrieve(sessionId);
}

function mapPaymentIntent(
  intent: Stripe.PaymentIntent
): StripePaymentIntentShape {
  return {
    id: intent.id,
    status: intent.status,
    amount: intent.amount,
    amount_received: intent.amount_received,
    currency: intent.currency,
    livemode: intent.livemode,
    metadata: (intent.metadata as Record<string, string> | null) ?? null,
  };
}

function mapRefund(refund: Stripe.Refund): VerifiedRefundShape {
  return {
    id: refund.id,
    status: refund.status ?? 'pending',
    amount: refund.amount,
    currency: refund.currency,
    payment_intent:
      typeof refund.payment_intent === 'string'
        ? refund.payment_intent
        : refund.payment_intent?.id ?? null,
    charge: typeof refund.charge === 'string' ? refund.charge : refund.charge?.id ?? null,
    livemode: (refund as Stripe.Refund & { livemode?: boolean }).livemode,
    failure_reason: refund.failure_reason ?? null,
    metadata: (refund.metadata as Record<string, string> | null) ?? null,
  };
}

export const stripeRefundAdapter: RefundStripeAdapter = {
  async createRefund(input) {
    const refund = await stripe.refunds.create(
      {
        payment_intent: input.paymentIntentId,
        amount: input.amountMinor,
        metadata: input.metadata,
      },
      { idempotencyKey: input.idempotencyKey }
    );
    return mapRefund(refund);
  },
  async retrieveRefund(refundId) {
    return mapRefund(await stripe.refunds.retrieve(refundId));
  },
  async retrieveCharge(chargeId) {
    const charge = await stripe.charges.retrieve(chargeId);
    const refunds = charge.refunds?.data ?? [];
    return {
      id: charge.id,
      livemode: charge.livemode,
      payment_intent:
        typeof charge.payment_intent === 'string'
          ? charge.payment_intent
          : charge.payment_intent?.id ?? null,
      amount: charge.amount,
      amount_refunded: charge.amount_refunded,
      currency: charge.currency,
      refunded: Boolean(charge.refunded),
      refundIds: refunds.map((entry) => entry.id),
    };
  },
};

export const stripePaymentWebhookAdapter: PaymentWebhookStripeAdapter = {
  async verifyWebhook(rawBody, signature) {
    return (await constructWebhookEvent(
      rawBody,
      signature
    )) as unknown as Awaited<
      ReturnType<PaymentWebhookStripeAdapter['verifyWebhook']>
    >;
  },
  async retrieveSession(sessionId) {
    return mapSession(await stripe.checkout.sessions.retrieve(sessionId));
  },
  async retrievePaymentIntent(paymentIntentId) {
    return mapPaymentIntent(
      await stripe.paymentIntents.retrieve(paymentIntentId)
    );
  },
};

export async function constructWebhookEvent(
  payload: string | Buffer,
  signature: string
) {
  return stripe.webhooks.constructEvent(
    payload,
    signature,
    process.env.STRIPE_WEBHOOK_SECRET || ''
  );
}
