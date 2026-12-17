import type prismaClient from './prisma';
import {
  decideRefundAttachment,
  moneyToMinorUnits,
  mapStripeRefundStatus,
  validateRefundAmount,
} from './refund-policy';
import type {
  CreatePendingRefundResult,
  RefundRecord,
  RefundRepository,
  RefundWebhookApplyResult,
  VerifiedRefundShape,
} from './refund-service';

type PrismaLike = typeof prismaClient;

function getDefaultClient(): PrismaLike {
  const loaded = require('./prisma') as { default?: PrismaLike };
  if (!loaded.default) throw new Error('PRISMA_CLIENT_UNAVAILABLE');
  return loaded.default;
}

function toRefundRecord(row: any, orderNumber?: string): RefundRecord {
  return {
    id: row.id,
    orderId: row.orderId,
    orderNumber: orderNumber ?? row.order?.orderNumber ?? '',
    paymentAttemptId: row.paymentAttemptId ?? null,
    paymentIntentId: row.paymentIntentId,
    stripeRefundId: row.stripeRefundId ?? null,
    stripeChargeId: row.stripeChargeId ?? null,
    amountMinor: row.amountMinor,
    currency: row.currency,
    status: row.status,
    idempotencyKey: row.idempotencyKey ?? null,
    reason: row.reason ?? null,
    failureReason: row.failureReason ?? null,
  };
}

function isForeignKeyOrUnique(error: any): boolean {
  return error?.code === 'P2002' || error?.code === 'P2003';
}

function isRetryableTransactionError(error: any): boolean {
  const code = String(error?.code ?? '');
  const message = String(error?.message ?? '');
  return (
    code === 'P2034' ||
    /\b(40001|40P01)\b/.test(message) ||
    /deadlock detected|could not serialize/i.test(message)
  );
}

async function wait(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function runTransactionWithRetry<T>(
  client: PrismaLike,
  operation: (tx: any) => Promise<T>
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      return await client.$transaction(operation);
    } catch (error) {
      lastError = error;
      if (!isRetryableTransactionError(error) || attempt === 3) throw error;
      await wait(20 * attempt);
    }
  }
  throw lastError;
}

/**
 * Serializes all refund accounting for one order. PostgreSQL row locks are
 * held until transaction end, so concurrent create/apply operations observe
 * committed pending and refunded totals instead of a stale snapshot.
 */
async function lockOrderByNumber(tx: any, orderNumber: string): Promise<boolean> {
  const rows = await tx.$queryRaw`
    SELECT "id" FROM "orders" WHERE "orderNumber" = ${orderNumber} FOR UPDATE
  `;
  return Array.isArray(rows) && rows.length > 0;
}

async function lockOrderById(tx: any, orderId: string): Promise<void> {
  await tx.$queryRaw`
    SELECT "id" FROM "orders" WHERE "id" = ${orderId} FOR UPDATE
  `;
}

export function createPrismaRefundRepository(
  client: PrismaLike = getDefaultClient()
): RefundRepository {
  return {
    async createPending(input): Promise<CreatePendingRefundResult> {
      try {
        return await runTransactionWithRetry(client, async (tx: any) => {
          const existing = await tx.refund.findUnique({
            where: { idempotencyKey: input.idempotencyKey },
            include: { order: true },
          });
          if (existing) {
            const sameCurrency =
              !input.currency ||
              existing.currency.toUpperCase() ===
                input.currency.toUpperCase();
            if (
              existing.order.orderNumber !== input.orderNumber ||
              existing.amountMinor !== input.amountMinor ||
              !sameCurrency
            ) {
              return {
                ok: false as const,
                code: 'IDEMPOTENCY_CONFLICT' as const,
                message:
                  'Idempotency key was already used for a different refund request.',
              };
            }
            return {
              ok: true as const,
              refund: toRefundRecord(existing, existing.order.orderNumber),
              existing: true,
              needsStripeCall:
                existing.status === 'PENDING' && !existing.stripeRefundId,
            };
          }

          const locked = await lockOrderByNumber(tx, input.orderNumber);
          if (!locked) {
            return {
              ok: false as const,
              code: 'ORDER_NOT_FOUND' as const,
              message: 'Order not found.',
            };
          }

          // Re-check after acquiring the order lock so a concurrent duplicate
          // key returns the committed row instead of failing a unique check.
          const afterLockExisting = await tx.refund.findUnique({
            where: { idempotencyKey: input.idempotencyKey },
            include: { order: true },
          });
          if (afterLockExisting) {
            const sameCurrency =
              !input.currency ||
              afterLockExisting.currency.toUpperCase() ===
                input.currency.toUpperCase();
            if (
              afterLockExisting.order.orderNumber !== input.orderNumber ||
              afterLockExisting.amountMinor !== input.amountMinor ||
              !sameCurrency
            ) {
              return {
                ok: false as const,
                code: 'IDEMPOTENCY_CONFLICT' as const,
                message:
                  'Idempotency key was already used for a different refund request.',
              };
            }
            return {
              ok: true as const,
              refund: toRefundRecord(
                afterLockExisting,
                afterLockExisting.order.orderNumber
              ),
              existing: true,
              needsStripeCall:
                afterLockExisting.status === 'PENDING' &&
                !afterLockExisting.stripeRefundId,
            };
          }

          const order = await tx.order.findUnique({
            where: { orderNumber: input.orderNumber },
            include: {
              paymentAttempts: { orderBy: { createdAt: 'desc' } },
              refunds: { where: { status: 'PENDING' } },
            },
          });

          if (!order) {
            return {
              ok: false as const,
              code: 'ORDER_NOT_FOUND' as const,
              message: 'Order not found.',
            };
          }

          const orderCurrency = String(order.currency).toUpperCase();
          if (
            input.currency &&
            input.currency.toUpperCase() !== orderCurrency
          ) {
            return {
              ok: false as const,
              code: 'CURRENCY_MISMATCH' as const,
              message: 'Refund currency does not match the order currency.',
            };
          }

          const pendingMinor = (order.refunds ?? []).reduce(
            (sum: number, refund: any) => sum + refund.amountMinor,
            0
          );
          const decision = validateRefundAmount(
            order,
            pendingMinor,
            input.amountMinor
          );
          if (!decision.ok) {
            const messages: Record<string, string> = {
              ORDER_NOT_REFUNDABLE: 'Order is not in a refundable payment state.',
              INVALID_AMOUNT: 'Refund amount must be a positive integer in minor units.',
              EXCEEDS_REMAINING: 'Refund amount exceeds the remaining refundable balance.',
              PENDING_REFUND_EXISTS: 'A pending refund already exists.',
            };
            const code =
              decision.reason === 'ORDER_NOT_REFUNDABLE'
                ? ('ORDER_NOT_REFUNDABLE' as const)
                : decision.reason === 'EXCEEDS_REMAINING'
                  ? ('EXCEEDS_REMAINING' as const)
                  : ('INVALID_AMOUNT' as const);
            return {
              ok: false as const,
              code,
              message: messages[decision.reason],
            };
          }

          const paidAttempt =
            order.paymentAttempts.find(
              (attempt: any) =>
                attempt.status === 'PAID' && attempt.stripePaymentIntentId
            ) ??
            order.paymentAttempts.find(
              (attempt: any) => attempt.stripePaymentIntentId
            );
          const paymentIntentId =
            order.paymentId || paidAttempt?.stripePaymentIntentId || null;
          if (!paymentIntentId || !paymentIntentId.startsWith('pi_')) {
            return {
              ok: false as const,
              code: 'MISSING_PAYMENT_INTENT' as const,
              message: 'A paid PaymentIntent is required before refunding.',
            };
          }

          const refund = await tx.refund.create({
            data: {
              orderId: order.id,
              paymentAttemptId: paidAttempt?.id ?? null,
              paymentIntentId,
              idempotencyKey: input.idempotencyKey,
              amountMinor: input.amountMinor,
              currency: orderCurrency,
              status: 'PENDING',
              reason: input.reason,
            },
          });

          await tx.orderTransition.create({
            data: {
              orderId: order.id,
              actorType: 'user',
              actorUserId: input.actorUserId,
              actorRole: input.actorRole,
              source: 'admin_refund',
              action: 'REFUND_REQUESTED',
              reason: input.reason || 'admin_refund_request',
              previousPaymentStatus: order.paymentStatus,
              newPaymentStatus: order.paymentStatus,
              previousFulfillmentStatus: order.status,
              newFulfillmentStatus: order.status,
              metadata: {
                refundId: refund.id,
                amountMinor: input.amountMinor,
                currency: orderCurrency,
              },
              createdAt: input.now,
            },
          });

          return {
            ok: true as const,
            refund: toRefundRecord(refund, order.orderNumber),
            existing: false,
            needsStripeCall: true,
          };
        });
      } catch (error: any) {
        if (!isForeignKeyOrUnique(error)) throw error;
        if (error?.code === 'P2002') {
          const existing = await client.refund.findUnique({
            where: { idempotencyKey: input.idempotencyKey },
            include: { order: true },
          });
          if (
            existing &&
            existing.order.orderNumber === input.orderNumber &&
            existing.amountMinor === input.amountMinor
          ) {
            return {
              ok: true,
              refund: toRefundRecord(existing, existing.order.orderNumber),
              existing: true,
              needsStripeCall:
                existing.status === 'PENDING' && !existing.stripeRefundId,
            };
          }
          return {
            ok: false,
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'Idempotency key conflict.',
          };
        }
        throw error;
      }
    },

    async attachStripeRefund(input) {
      return runTransactionWithRetry(client, async (tx: any) => {
        const lockedRows = await tx.$queryRaw`
          SELECT "id" FROM "refunds" WHERE "id" = ${input.refundId} FOR UPDATE
        `;
        if (!Array.isArray(lockedRows) || lockedRows.length === 0) {
          throw new Error('REFUND_NOT_FOUND');
        }
        const existing = await tx.refund.findUnique({
          where: { id: input.refundId },
          include: { order: true },
        });
        if (!existing) throw new Error('REFUND_NOT_FOUND');

        const decision = decideRefundAttachment(existing, {
          stripeRefundId: input.stripeRefundId,
          stripeStatus: input.stripeStatus,
        });
        if (decision.kind === 'conflict') {
          throw new Error(decision.reason);
        }
        if (decision.kind === 'keep') {
          return toRefundRecord(existing, existing.order.orderNumber);
        }

        const updatedResult = await tx.refund.updateMany({
          where: {
            id: input.refundId,
            status: 'PENDING',
            OR: [
              { stripeRefundId: null },
              { stripeRefundId: input.stripeRefundId },
            ],
          },
          data: {
            stripeRefundId: input.stripeRefundId,
            stripeChargeId: input.stripeChargeId,
            status: decision.status,
            failureReason: decision.failureReason
              ? decision.failureReason.slice(0, 300)
              : null,
          },
        });
        if (updatedResult.count !== 1) {
          throw new Error('REFUND_ATTACH_CONFLICT');
        }
        const updated = await tx.refund.findUniqueOrThrow({
          where: { id: input.refundId },
        });
        return toRefundRecord(updated, existing.order.orderNumber);
      });
    },

    async markCreationUncertain(input) {
      await client.refund.updateMany({
        where: { id: input.refundId, status: 'PENDING' },
        data: { failureReason: input.failureReason.slice(0, 300) },
      });
    },

    async markCreationFailed(input) {
      await client.refund.updateMany({
        where: { id: input.refundId, status: 'PENDING' },
        data: {
          status: 'FAILED',
          failureReason: input.failureReason.slice(0, 300),
        },
      });
    },

    async applyVerifiedRefund(input: {
      eventId: string;
      stripeRefund: VerifiedRefundShape;
      expectedLivemode: boolean;
      now: Date;
    }): Promise<RefundWebhookApplyResult> {
      const stripeRefund = input.stripeRefund;
      if (
        stripeRefund.livemode !== undefined &&
        stripeRefund.livemode !== null &&
        stripeRefund.livemode !== input.expectedLivemode
      ) {
        return { status: 'needs_review', reason: 'REFUND_LIVEMODE_MISMATCH' };
      }
      if (
        typeof stripeRefund.amount !== 'number' ||
        !Number.isInteger(stripeRefund.amount) ||
        stripeRefund.amount <= 0
      ) {
        return { status: 'needs_review', reason: 'REFUND_AMOUNT_INVALID' };
      }
      const mapped = mapStripeRefundStatus(stripeRefund.status);
      if (!mapped) {
        return {
          status: 'needs_review',
          reason: 'REFUND_STATUS_UNRECOGNIZED',
        };
      }
      if (!stripeRefund.payment_intent) {
        return {
          status: 'needs_review',
          reason: 'REFUND_PAYMENT_INTENT_MISSING',
        };
      }

      return runTransactionWithRetry(client, async (tx: any) => {
        let refund = await tx.refund.findUnique({
          where: { stripeRefundId: stripeRefund.id },
          include: {
            order: {
              include: { user: { select: { email: true } } },
            },
          },
        });

        // Webhook delivery can arrive after Stripe created the refund but
        // before the local attachment committed. Stripe creation metadata has
        // our local refund id, so use it only if payment/amount/currency match
        // and the local record has no conflicting Stripe refund id.
        if (!refund && typeof stripeRefund.metadata?.refundDbId === 'string') {
          const candidate = await tx.refund.findUnique({
            where: { id: stripeRefund.metadata.refundDbId },
            include: {
              order: {
                include: { user: { select: { email: true } } },
              },
            },
          });
          if (candidate) {
            if (
              candidate.stripeRefundId &&
              candidate.stripeRefundId !== stripeRefund.id
            ) {
              return {
                status: 'needs_review' as const,
                reason: 'REFUND_STRIPE_ID_CONFLICT',
                refundId: candidate.id,
                orderId: candidate.orderId,
              };
            }
            if (
              candidate.paymentIntentId !== stripeRefund.payment_intent ||
              candidate.amountMinor !== stripeRefund.amount ||
              candidate.currency.toUpperCase() !==
                String(stripeRefund.currency).toUpperCase() ||
              candidate.order.paymentId !== candidate.paymentIntentId ||
              String(candidate.order.currency).toUpperCase() !==
                candidate.currency.toUpperCase()
            ) {
              return {
                status: 'needs_review' as const,
                reason: 'REFUND_VERIFICATION_MISMATCH',
                refundId: candidate.id,
                orderId: candidate.orderId,
              };
            }
            const attached = await tx.refund.updateMany({
              where: {
                id: candidate.id,
                OR: [
                  { stripeRefundId: null },
                  { stripeRefundId: stripeRefund.id },
                ],
              },
              data: {
                stripeRefundId: stripeRefund.id,
                ...(stripeRefund.charge !== undefined
                  ? {
                      stripeChargeId:
                        typeof stripeRefund.charge === 'string'
                          ? stripeRefund.charge
                          : null,
                    }
                  : {}),
              },
            });
            if (attached.count !== 1) {
              return {
                status: 'needs_review' as const,
                reason: 'REFUND_ATTACH_CONFLICT',
                refundId: candidate.id,
                orderId: candidate.orderId,
              };
            }
            refund = await tx.refund.findUnique({
              where: { id: candidate.id },
              include: {
                order: {
                  include: { user: { select: { email: true } } },
                },
              },
            });
          }
        }

        if (!refund) {
          return {
            status: 'needs_review' as const,
            reason: 'REFUND_NOT_FOUND_LOCALLY',
          };
        }

        // Lock the order, then re-read refund/order so two concurrent apply
        // transactions cannot both add to amountRefundedMinor.
        await lockOrderById(tx, refund.orderId);
        const lockedRefund = await tx.refund.findUnique({
          where: { id: refund.id },
          include: {
            order: {
              include: { user: { select: { email: true } } },
            },
          },
        });
        if (!lockedRefund) {
          return {
            status: 'needs_review' as const,
            reason: 'REFUND_NOT_FOUND_LOCALLY',
          };
        }
        refund = lockedRefund;
        const order = refund.order;
        const review = (reason: string) =>
          ({
            status: 'needs_review' as const,
            reason,
            refundId: refund.id,
            orderId: order.id,
          }) as const;

        if (
          refund.paymentIntentId !== stripeRefund.payment_intent ||
          refund.amountMinor !== stripeRefund.amount ||
          refund.currency.toUpperCase() !==
            String(stripeRefund.currency).toUpperCase() ||
          order.paymentId !== refund.paymentIntentId ||
          String(order.currency).toUpperCase() !==
            refund.currency.toUpperCase()
        ) {
          return review('REFUND_VERIFICATION_MISMATCH');
        }

        if (mapped === 'PENDING') {
          return {
            status: 'ignored',
            reason: 'STRIPE_REFUND_STILL_PENDING',
          } as const;
        }

        if (mapped === 'SUCCEEDED') {
          if (refund.status === 'SUCCEEDED') {
            return {
              status: 'already_applied',
              fullRefund: order.paymentStatus === 'REFUNDED',
            } as const;
          }
          if (
            refund.status === 'FAILED' ||
            refund.status === 'CANCELED'
          ) {
            return review('REFUND_STATE_TERMINAL_CONFLICT');
          }

          const orderTotalMinor = moneyToMinorUnits(order.total);
          if (orderTotalMinor === null) {
            return review('ORDER_TOTAL_INVALID');
          }
          const newRefunded = order.amountRefundedMinor + refund.amountMinor;
          if (newRefunded > orderTotalMinor) {
            return review('REFUND_EXCEEDS_ORDER_TOTAL');
          }
          if (
            !['PAID', 'PARTIALLY_REFUNDED'].includes(order.paymentStatus)
          ) {
            return review('ORDER_NOT_REFUNDABLE_AT_APPLY');
          }

          const fullRefund = newRefunded === orderTotalMinor;
          const refundUpdated = await tx.refund.updateMany({
            where: { id: refund.id, status: 'PENDING' },
            data: {
              status: 'SUCCEEDED',
              failureReason: null,
              refundedAt: input.now,
            },
          });
          if (refundUpdated.count !== 1) {
            return review('REFUND_CONCURRENT_UPDATE');
          }

          const newPaymentStatus = fullRefund
            ? 'REFUNDED'
            : 'PARTIALLY_REFUNDED';
          const newOrderStatus = fullRefund ? 'REFUNDED' : order.status;
          const orderUpdated = await tx.order.updateMany({
            where: {
              id: order.id,
              amountRefundedMinor: order.amountRefundedMinor,
              paymentStatus: { in: ['PAID', 'PARTIALLY_REFUNDED'] },
            },
            data: {
              amountRefundedMinor: newRefunded,
              paymentStatus: newPaymentStatus,
              status: newOrderStatus,
              refundedAt: fullRefund ? input.now : order.refundedAt,
            },
          });
          if (orderUpdated.count !== 1) {
            throw new Error('REFUND_ORDER_UPDATE_CONFLICT');
          }

          await tx.orderTransition.create({
            data: {
              orderId: order.id,
              actorType: 'stripe',
              source: 'webhook',
              action: fullRefund
                ? 'REFUND_SUCCEEDED_FULL'
                : 'REFUND_SUCCEEDED_PARTIAL',
              reason: 'verified_stripe_refund',
              previousPaymentStatus: order.paymentStatus,
              newPaymentStatus,
              previousFulfillmentStatus: order.status,
              newFulfillmentStatus: newOrderStatus,
              metadata: {
                eventId: input.eventId,
                refundId: refund.id,
                stripeRefundId: stripeRefund.id,
                amountMinor: refund.amountMinor,
                amountRefundedMinor: newRefunded,
                currency: refund.currency,
                fullRefund,
              },
            },
          });

          await tx.outboxMessage.upsert({
            where: { dedupeKey: `refund-succeeded:${refund.id}` },
            create: {
              orderId: order.id,
              type: `REFUND_SUCCEEDED_${refund.id}`,
              dedupeKey: `refund-succeeded:${refund.id}`,
              recipientEmail: order.user?.email ?? null,
              payload: {
                orderNumber: order.orderNumber,
                amountMinor: refund.amountMinor,
                currency: refund.currency,
                fullRefund,
              },
              status: 'PENDING',
            },
            update: {},
          });

          return {
            status: 'applied',
            fullRefund,
          } as const;
        }

        // failed or canceled
        if (refund.status === mapped) {
          return {
            status: 'ignored',
            reason: 'REFUND_FAILURE_ALREADY_RECORDED',
          } as const;
        }
        if (refund.status === 'SUCCEEDED') {
          return review('REFUND_STATE_DOWNGRADE_BLOCKED');
        }
        const failedUpdated = await tx.refund.updateMany({
          where: { id: refund.id, status: { in: ['PENDING', 'FAILED', 'CANCELED'] } },
          data: {
            status: mapped,
            failureReason:
              stripeRefund.failure_reason ||
              `STRIPE_REFUND_${stripeRefund.status.toUpperCase()}`,
          },
        });
        if (failedUpdated.count !== 1) {
          return review('REFUND_CONCURRENT_UPDATE');
        }

        await tx.orderTransition.create({
          data: {
            orderId: order.id,
            actorType: 'stripe',
            source: 'webhook',
            action:
              mapped === 'CANCELED' ? 'REFUND_CANCELED' : 'REFUND_FAILED',
            reason: 'verified_stripe_refund_failure',
            previousPaymentStatus: order.paymentStatus,
            newPaymentStatus: order.paymentStatus,
            previousFulfillmentStatus: order.status,
            newFulfillmentStatus: order.status,
            metadata: {
              eventId: input.eventId,
              refundId: refund.id,
              stripeRefundId: stripeRefund.id,
              amountMinor: refund.amountMinor,
            },
          },
        });
        return { status: 'failed_recorded' } as const;
      });
    },
  };
}
