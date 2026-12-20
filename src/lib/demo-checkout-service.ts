import prisma from './prisma';
import { expectedStripeLivemodeWithConfig } from './payment-verification';
import { mergeLineItems } from './order-policy';
import { priceCheckoutLines, decimalAmount } from './checkout-pricing';
import { generateOrderNumber } from './utils';
import { isValidCheckoutIdempotencyKey } from './checkout-idempotency';
import { CheckoutRequestError } from './checkout-types';

/**
 * Demo checkout is an explicit, clearly labeled fallback used only when card
 * payments (Stripe) are not correctly configured for this deployment.
 *
 * A demo order is always saved unpaid: paymentStatus stays PENDING and no
 * PaymentAttempt or fake webhook is created. It goes through the same server
 * side pricing, stock checks, atomic stock reservation and authorization as a
 * normal order. Stock is reserved (not consumed) and can be released by the
 * normal unpaid-order cancellation flow.
 */
export function isDemoCheckoutAvailable(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (env.DEMO_CHECKOUT_ENABLED === 'false') return false;
  if (env.DEMO_CHECKOUT_ENABLED === 'true') return true;
  return !expectedStripeLivemodeWithConfig({ env }).ok;
}

export type DemoCheckoutResult =
  | {
      state: 'placed';
      statusCode: 200;
      orderNumber: string;
      replayed: boolean;
    }
  | {
      state: 'failed';
      statusCode: number;
      code: string;
      message: string;
    };

export async function executeDemoCheckout(input: {
  userId: string;
  idempotencyKey: string;
  items: unknown;
  shippingAddress: Record<string, unknown>;
}): Promise<DemoCheckoutResult> {
  if (typeof input.userId !== 'string' || !input.userId) {
    return {
      state: 'failed',
      statusCode: 401,
      code: 'unauthorized',
      message: 'You must be signed in to check out.',
    };
  }

  if (!isValidCheckoutIdempotencyKey(input.idempotencyKey)) {
    return {
      state: 'failed',
      statusCode: 400,
      code: 'invalid_idempotency_key',
      message: 'A valid checkout idempotency key is required.',
    };
  }

  const items = mergeLineItems(input.items);
  if (!items) {
    return {
      state: 'failed',
      statusCode: 400,
      code: 'invalid_items',
      message: 'One or more cart items are invalid.',
    };
  }

  const paymentId = `demo:${input.idempotencyKey}`;

  try {
    return await prisma.$transaction(
      async (tx: any) => {
        // Serialize retries of the same checkout key so a double submit
        // cannot create two demo orders. The lock is released on commit.
        const lockKey = `demo-checkout:${input.userId}:${input.idempotencyKey}`;
        // The lock function returns void, which Prisma cannot deserialize;
        // the CTE executes the lock and the outer query returns an integer.
        await tx.$queryRaw`WITH lock AS (SELECT pg_advisory_xact_lock(hashtext(${lockKey}))) SELECT 1 AS locked`;

        const existing = await tx.order.findFirst({
          where: {
            userId: input.userId,
            paymentMethod: 'demo',
            paymentId,
          },
          select: { orderNumber: true },
        });
        if (existing) {
          return {
            state: 'placed' as const,
            statusCode: 200 as const,
            orderNumber: existing.orderNumber as string,
            replayed: true,
          };
        }

        const productIds = [...new Set(items.map((item) => item.productId))];
        const variantIds = [
          ...new Set(
            items
              .map((item) => item.variantId)
              .filter((value): value is string => Boolean(value))
          ),
        ];

        const [products, variants] = await Promise.all([
          tx.product.findMany({
            where: { id: { in: productIds }, isActive: true, deletedAt: null },
          }),
          variantIds.length > 0
            ? tx.productVariant.findMany({ where: { id: { in: variantIds } } })
            : Promise.resolve([]),
        ]);

        const pricing = priceCheckoutLines(items, products, variants);

        const newOrder = await tx.order.create({
          data: {
            orderNumber: generateOrderNumber(),
            userId: input.userId,
            // paymentStatus and status use the schema defaults (PENDING).
            // A demo order is never marked PAID.
            paymentMethod: 'demo',
            paymentId,
            subtotal: decimalAmount(pricing.subtotalMinor),
            tax: decimalAmount(pricing.taxMinor),
            shipping: decimalAmount(pricing.shippingMinor),
            discount: decimalAmount(pricing.discountMinor),
            total: decimalAmount(pricing.totalMinor),
            currency: pricing.currency,
            shippingAddress: input.shippingAddress,
            billingAddress: input.shippingAddress,
            notes: 'Demo order — no payment charged.',
            items: {
              create: pricing.lines.map((line) => ({
                productId: line.productId,
                variantId: line.variantId,
                name: line.name,
                sku: line.sku,
                quantity: line.quantity,
                price: decimalAmount(line.unitPriceMinor),
                total: decimalAmount(line.lineTotalMinor),
              })),
            },
          },
          include: { items: true },
        });

        for (const line of pricing.lines) {
          const updated = line.variantId
            ? await tx.productVariant.updateMany({
                where: {
                  id: line.variantId,
                  stock: { gte: line.quantity },
                },
                data: { stock: { decrement: line.quantity } },
              })
            : await tx.product.updateMany({
                where: { id: line.productId, stock: { gte: line.quantity } },
                data: { stock: { decrement: line.quantity } },
              });

          if (updated.count === 0) {
            throw new CheckoutRequestError(
              `Insufficient stock for ${line.name}`,
              400,
              'INSUFFICIENT_STOCK'
            );
          }
        }

        await tx.inventoryReservation.createMany({
          data: (newOrder.items ?? []).map((item: any) => ({
            orderId: newOrder.id,
            orderItemId: item.id,
            productId: item.productId,
            variantId: item.variantId ?? null,
            quantity: item.quantity,
            status: 'RESERVED',
          })),
        });

        await tx.orderTransition.create({
          data: {
            orderId: newOrder.id,
            actorType: 'user',
            actorUserId: input.userId,
            actorRole: 'CUSTOMER',
            source: 'demo_checkout',
            action: 'DEMO_ORDER_PLACED',
            reason: 'Demo order placed without payment (card payments unavailable)',
            newPaymentStatus: 'PENDING',
            newFulfillmentStatus: 'PENDING',
            metadata: {
              paymentMethod: 'demo',
              paymentStatus: 'PENDING',
              charged: false,
            },
          },
        });

        return {
          state: 'placed' as const,
          statusCode: 200 as const,
          orderNumber: newOrder.orderNumber as string,
          replayed: false,
        };
      },
      { maxWait: 10000, timeout: 20000 }
    );
  } catch (error) {
    if (error instanceof CheckoutRequestError) {
      return {
        state: 'failed',
        statusCode: error.statusCode,
        code: error.code,
        message: error.message,
      };
    }
    console.error(
      'demo checkout error:',
      error instanceof Error ? error.name : 'UnknownError'
    );
    return {
      state: 'failed',
      statusCode: 500,
      code: 'checkout_failed',
      message: 'Could not place the demo order. Please try again.',
    };
  }
}
