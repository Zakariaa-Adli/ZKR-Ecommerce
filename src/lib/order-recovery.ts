import prisma from '@/lib/prisma';
import { canReleaseOrderStock } from '@/lib/order-policy';

/**
 * Order recovery helpers.
 *
 * Every stock restore is guarded by a conditional order transition, so a
 * duplicate webhook, retry or repeated call can never restore stock twice.
 * Variant lines restore variant stock; base product lines restore product
 * stock.
 */

type StockItem = {
  productId: string;
  variantId: string | null;
  quantity: number;
};

export async function restoreOrderStock(
  tx: any,
  items: StockItem[]
): Promise<void> {
  for (const item of items) {
    if (item.variantId) {
      await tx.productVariant.updateMany({
        where: { id: item.variantId },
        data: { stock: { increment: item.quantity } },
      });
    } else {
      await tx.product.updateMany({
        where: { id: item.productId },
        data: { stock: { increment: item.quantity } },
      });
    }
  }
}

/**
 * Releases an unpaid order whose Checkout Session expired, failed or could
 * not be created by a definitive Stripe error. Returns true only for the call
 * that performed the transition.
 */
export async function releaseUnpaidOrder(orderNumber: string): Promise<boolean> {
  return prisma.$transaction(async (tx: any) => {
    const order = await tx.order.findUnique({
      where: { orderNumber },
      include: { items: true },
    });

    if (!order || !canReleaseOrderStock(order)) return false;

    const released = await tx.order.updateMany({
      where: {
        id: order.id,
        paymentStatus: 'PENDING',
        status: { notIn: ['CANCELLED', 'REFUNDED', 'FAILED'] },
      },
      data: { status: 'FAILED' },
    });

    if (released.count === 0) return false;

    await restoreOrderStock(tx, order.items);
    return true;
  });
}

export type CancelUnpaidResult =
  | 'cancelled'
  | 'not_found'
  | 'paid'
  | 'not_cancellable';

/**
 * Cancels an unpaid pending order for its owner. A paid order is never
 * cancelled here because that would need a verified refund. Stock is restored
 * exactly once for product and variant lines.
 */
export async function cancelUnpaidOrderForUser(
  orderNumber: string,
  userId: string
): Promise<CancelUnpaidResult> {
  return prisma.$transaction(async (tx: any) => {
    const order = await tx.order.findUnique({
      where: { orderNumber },
      include: { items: true },
    });

    if (!order || order.userId !== userId) return 'not_found';

    if (order.paymentStatus !== 'PENDING') return 'paid';

    if (order.status !== 'PENDING') return 'not_cancellable';

    const cancelled = await tx.order.updateMany({
      where: {
        id: order.id,
        userId,
        paymentStatus: 'PENDING',
        status: 'PENDING',
      },
      data: { status: 'CANCELLED' },
    });

    if (cancelled.count === 0) return 'not_cancellable';

    await restoreOrderStock(tx, order.items);
    return 'cancelled';
  });
}
