import Stripe from 'stripe';
import type {
  StripeCheckoutAdapter,
  StripeCheckoutSession,
} from './checkout-types';
import { getStripeSessionLookupWindow } from './checkout-idempotency';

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
