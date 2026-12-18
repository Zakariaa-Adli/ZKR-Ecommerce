import { NextResponse } from 'next/server';
import { consoleCheckoutLogger } from '@/lib/checkout-service';
import { processStripeWebhook } from '@/lib/payment-webhook';
import { createPrismaPaymentWebhookRepository } from '@/lib/payment-webhook-repository';
import {
  stripePaymentWebhookAdapter,
  stripeRefundAdapter,
} from '@/lib/stripe';
import { createPrismaRefundRepository } from '@/lib/refund-repository';
import { expectedStripeLivemodeWithConfig } from '@/lib/payment-verification';
import { readBoundedTextBody } from '@/lib/request-limits';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const WEBHOOK_BODY_MAX_BYTES = 256 * 1024;

export async function POST(req: Request) {
  if (!process.env.STRIPE_WEBHOOK_SECRET) {
    console.error('Stripe webhook received without STRIPE_WEBHOOK_SECRET configured.');
    return NextResponse.json(
      { error: 'Webhook is not configured' },
      { status: 500 }
    );
  }

  const mode = expectedStripeLivemodeWithConfig();
  if (!mode.ok) {
    consoleCheckoutLogger.error('payment.webhook_mode_config_invalid', {
      reason: mode.reason,
    });
    return NextResponse.json(
      { error: 'Webhook mode configuration is invalid' },
      { status: 503 }
    );
  }

  const bodyResult = await readBoundedTextBody(req, {
    maxBytes: WEBHOOK_BODY_MAX_BYTES,
    requireJson: true,
  });
  if (!bodyResult.ok) {
    return NextResponse.json(
      { error: bodyResult.error },
      { status: bodyResult.status }
    );
  }
  const rawBody = bodyResult.text;
  const signature = req.headers.get('stripe-signature');

  try {
    const outcome = await processStripeWebhook(
      {
        repository: createPrismaPaymentWebhookRepository(),
        stripe: stripePaymentWebhookAdapter,
        refunds: {
          repository: createPrismaRefundRepository(),
          stripe: stripeRefundAdapter,
          expectedLivemode: mode.expectedLivemode,
        },
        expectedLivemode: mode.expectedLivemode,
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
