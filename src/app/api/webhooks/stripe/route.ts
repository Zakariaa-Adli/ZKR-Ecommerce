import { NextResponse } from 'next/server';
import { consoleCheckoutLogger } from '@/lib/checkout-service';
import { processStripeWebhook } from '@/lib/payment-webhook';
import { createPrismaPaymentWebhookRepository } from '@/lib/payment-webhook-repository';
import {
  stripePaymentWebhookAdapter,
  stripeRefundAdapter,
} from '@/lib/stripe';
import { createPrismaRefundRepository } from '@/lib/refund-repository';
import { expectedStripeLivemode } from '@/lib/payment-verification';

export async function POST(req: Request) {
  if (!process.env.STRIPE_WEBHOOK_SECRET) {
    console.error('Stripe webhook received without STRIPE_WEBHOOK_SECRET configured.');
    return NextResponse.json(
      { error: 'Webhook is not configured' },
      { status: 500 }
    );
  }

  const rawBody = await req.text();
  const signature = req.headers.get('stripe-signature');

  try {
    const outcome = await processStripeWebhook(
      {
        repository: createPrismaPaymentWebhookRepository(),
        stripe: stripePaymentWebhookAdapter,
        refunds: {
          repository: createPrismaRefundRepository(),
          stripe: stripeRefundAdapter,
          expectedLivemode: expectedStripeLivemode(),
        },
        logger: consoleCheckoutLogger,
      },
      { rawBody, signature }
    );
    return NextResponse.json(outcome.body, { status: outcome.statusCode });
  } catch (error: any) {
    consoleCheckoutLogger.error('payment.webhook_route_error', {
      errorName: typeof error?.name === 'string' ? error.name : 'UnknownError',
    });
    return NextResponse.json(
      { error: 'Webhook handling failed' },
      { status: 500 }
    );
  }
}
