import prismaClient from './prisma';
import { releaseUnpaidOrderInTransaction } from './order-recovery';
import { generateOrderNumber } from './utils';
import { priceCheckoutLines, decimalAmount } from './checkout-pricing';
import {
  ActiveCheckoutConflictError,
  CheckoutRequestError,
  IdempotencyKeyConflictError,
  type CheckoutAttemptRecord,
  type CheckoutOrderRecord,
  type CheckoutRepository,
  type CreateCheckoutAttemptInput,
} from './checkout-types';

type PrismaLike = typeof prismaClient;

function toOrderRecord(order: any): CheckoutOrderRecord {
  return {
    id: order.id,
    orderNumber: order.orderNumber,
    userId: order.userId,
    status: order.status,
    paymentStatus: order.paymentStatus,
    currency: order.currency,
    total: order.total?.toString ? order.total.toString() : String(order.total),
    shippingAddress: order.shippingAddress,
    paymentMethod: order.paymentMethod,
    items: (order.items ?? []).map((item: any) => ({
      productId: item.productId,
      variantId: item.variantId ?? null,
      quantity: item.quantity,
    })),
    needsReview: Boolean(order.needsReview),
    needsReviewReason: order.needsReviewReason ?? null,
  };
}

function toAttemptRecord(attempt: any, order: any): CheckoutAttemptRecord {
  return {
    id: attempt.id,
    orderId: attempt.orderId,
    userId: attempt.userId,
    idempotencyKey: attempt.idempotencyKey,
    amountMinor: attempt.amountMinor,
    currency: attempt.currency,
    status: attempt.status,
    stripeSessionId: attempt.stripeSessionId ?? null,
    stripeSessionUrl: attempt.stripeSessionUrl ?? null,
    expiresAt: attempt.expiresAt ?? null,
    failureCode: attempt.failureCode ?? null,
    lastError: attempt.lastError ?? null,
    needsReview: Boolean(attempt.needsReview),
    needsReviewReason: attempt.needsReviewReason ?? null,
    createdAt: attempt.createdAt,
    updatedAt: attempt.updatedAt,
    order: toOrderRecord(order),
  };
}

function isActiveSlotUniqueViolation(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as { code?: unknown; meta?: { target?: unknown } };
  if (record.code !== 'P2002') return false;
  const target = record.meta?.target;
  if (Array.isArray(target)) {
    return target.some(
      (entry) => typeof entry === 'string' && entry.includes('activeSlot')
    );
  }
  return typeof target === 'string' && target.includes('activeSlot');
}

function isIdempotencyUniqueViolation(error: unknown): boolean {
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
        (entry.includes('idempotencyKey') || entry.includes('userId_idempotencyKey'))
    );
  }
  if (typeof target === 'string') {
    return (
      target.includes('idempotencyKey') ||
      target.includes('userId_idempotencyKey')
    );
  }
  return false;
}

export function createPrismaCheckoutRepository(
  client: PrismaLike = prismaClient
): CheckoutRepository {
  return {
    async findAttemptByKey(userId, idempotencyKey) {
      const attempt = await client.paymentAttempt.findUnique({
        where: {
          userId_idempotencyKey: { userId, idempotencyKey },
        },
        include: { order: { include: { items: true } } },
      });

      if (!attempt) return null;
      return toAttemptRecord(attempt, attempt.order);
    },

    async findAttemptById(attemptId) {
      const attempt = await client.paymentAttempt.findUnique({
        where: { id: attemptId },
        include: { order: { include: { items: true } } },
      });

      if (!attempt) return null;
      return toAttemptRecord(attempt, attempt.order);
    },

    async findActiveAttemptByCart(userId, cartFingerprint) {
      const attempt = await client.paymentAttempt.findFirst({
        where: { userId, activeSlot: cartFingerprint },
        include: { order: { include: { items: true } } },
      });

      if (!attempt) return null;
      return toAttemptRecord(attempt, attempt.order);
    },

    async createAttemptWithOrder(input: CreateCheckoutAttemptInput) {
      try {
        return await client.$transaction(async (tx: any) => {
          const productIds = [
            ...new Set(input.items.map((item) => item.productId)),
          ];
          const variantIds = [
            ...new Set(
              input.items
                .map((item) => item.variantId)
                .filter((value): value is string => Boolean(value))
            ),
          ];

          const [products, variants] = await Promise.all([
            tx.product.findMany({
              where: {
                id: { in: productIds },
                isActive: true,
                deletedAt: null,
              },
            }),
            variantIds.length > 0
              ? tx.productVariant.findMany({
                  where: { id: { in: variantIds } },
                })
              : Promise.resolve([]),
          ]);

          const pricing = priceCheckoutLines(input.items, products, variants);

          const newOrder = await tx.order.create({
            data: {
              orderNumber: generateOrderNumber(),
              userId: input.userId,
              paymentMethod: input.paymentMethod,
              subtotal: decimalAmount(pricing.subtotalMinor),
              tax: decimalAmount(pricing.taxMinor),
              shipping: decimalAmount(pricing.shippingMinor),
              discount: decimalAmount(pricing.discountMinor),
              total: decimalAmount(pricing.totalMinor),
              currency: pricing.currency,
              shippingAddress: input.shippingAddress,
              billingAddress: input.shippingAddress,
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
                  where: {
                    id: line.productId,
                    stock: { gte: line.quantity },
                  },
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

          const attempt = await tx.paymentAttempt.create({
            data: {
              orderId: newOrder.id,
              userId: input.userId,
              idempotencyKey: input.idempotencyKey,
              cartFingerprint: input.cartFingerprint,
              activeSlot: input.cartFingerprint,
              amountMinor: pricing.totalMinor,
              currency: pricing.currency,
              status: 'CREATING',
              expiresAt: input.plannedExpiresAt,
            },
          });

          return toAttemptRecord(attempt, newOrder);
        });
      } catch (error) {
        if (isActiveSlotUniqueViolation(error)) {
          throw new ActiveCheckoutConflictError();
        }
        if (isIdempotencyUniqueViolation(error)) {
          throw new IdempotencyKeyConflictError();
        }
        throw error;
      }
    },

    async promoteAttemptToOpen(attemptId, session) {
      const updated = await client.paymentAttempt.updateMany({
        where: {
          id: attemptId,
          status: 'CREATING',
          OR: [{ stripeSessionId: null }, { stripeSessionId: session.id }],
        },
        data: {
          status: 'OPEN',
          stripeSessionId: session.id,
          stripeSessionUrl: session.url,
          ...(session.expiresAt ? { expiresAt: session.expiresAt } : {}),
          failureCode: null,
          lastError: null,
          lastSyncedAt: new Date(),
        },
      });

      return updated.count === 1;
    },

    async recordAttemptError(attemptId, data) {
      await client.paymentAttempt.updateMany({
        where: {
          id: attemptId,
          status: { in: ['CREATING', 'OPEN'] },
        },
        data: {
          lastError: data.lastError,
          ...(data.needsReview !== undefined
            ? { needsReview: data.needsReview }
            : {}),
          ...(data.needsReviewReason !== undefined
            ? { needsReviewReason: data.needsReviewReason }
            : {}),
        },
      });
    },

    async failAttemptAndReleaseOrder(attemptId, orderNumber, data) {
      return client.$transaction(async (tx: any) => {
        const released = await releaseUnpaidOrderInTransaction(
          tx,
          orderNumber
        );
        if (!released) {
          return { released: false, attemptUpdated: false };
        }

        const updated = await tx.paymentAttempt.updateMany({
          where: {
            id: attemptId,
            status: 'CREATING',
            stripeSessionId: null,
          },
          data: {
            status: 'FAILED',
            activeSlot: null,
            failureCode: data.failureCode,
            lastError: data.lastError,
          },
        });

        if (updated.count !== 1) {
          // Roll back the order release and stock restore if the attempt
          // cannot be made terminal in the same transaction.
          throw new CheckoutRequestError(
            'Payment attempt state could not be updated',
            503,
            'ATTEMPT_UPDATE_FAILED'
          );
        }

        return { released: true, attemptUpdated: true };
      });
    },

    async expireAttemptAndReleaseOrder(
      attemptId,
      orderNumber,
      expectedSessionId
    ) {
      return client.$transaction(async (tx: any) => {
        const released = await releaseUnpaidOrderInTransaction(
          tx,
          orderNumber
        );
        if (!released) {
          return { released: false, attemptUpdated: false };
        }

        const updated = await tx.paymentAttempt.updateMany({
          where: {
            id: attemptId,
            status: { in: ['CREATING', 'OPEN'] },
            stripeSessionId: expectedSessionId,
          },
          data: {
            status: 'EXPIRED',
            activeSlot: null,
            lastError: null,
            lastSyncedAt: new Date(),
          },
        });

        if (updated.count !== 1) {
          throw new CheckoutRequestError(
            'Payment attempt state could not be updated',
            503,
            'ATTEMPT_UPDATE_FAILED'
          );
        }

        return { released: true, attemptUpdated: true };
      });
    },

    async flagOrderNeedsReview(orderId, reason) {
      await client.order.updateMany({
        where: { id: orderId, paymentStatus: 'PENDING' },
        data: { needsReview: true, needsReviewReason: reason },
      });
    },
  };
}
