import {
  canReleaseOrderStock,
  releaseUnpaidOrderWhere,
} from './order-policy';

export type StockItem = {
  productId: string;
  variantId: string | null;
  quantity: number;
};

export type ReservationItem = {
  id: string;
  productId: string;
  variantId: string | null;
  quantity: number;
  status: string;
};

export type ReleaseOrderOptions = {
  attemptStatus?: 'FAILED' | 'EXPIRED' | 'CANCELLED';
  failureCode?: string;
};

export type CancelUnpaidResult =
  | 'cancelled'
  | 'not_found'
  | 'paid'
  | 'not_cancellable';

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

export async function consumeReservationsInTransaction(
  tx: any,
  orderId: string
): Promise<{ count: number }> {
  return tx.inventoryReservation.updateMany({
    where: { orderId, status: 'RESERVED' },
    data: { status: 'CONSUMED', consumedAt: new Date() },
  });
}

async function restoreReservedStock(
  tx: any,
  order: { items: StockItem[]; inventoryReservations?: ReservationItem[] }
): Promise<void> {
  const reservations = order.inventoryReservations ?? [];

  if (reservations.length === 0) {
    await restoreOrderStock(tx, order.items);
    return;
  }

  const now = new Date();
  for (const reservation of reservations) {
    if (reservation.status !== 'RESERVED') continue;
    const changed = await tx.inventoryReservation.updateMany({
      where: { id: reservation.id, status: 'RESERVED' },
      data: { status: 'RELEASED', releasedAt: now },
    });
    if (changed.count !== 1) continue;

    if (reservation.variantId) {
      await tx.productVariant.updateMany({
        where: { id: reservation.variantId },
        data: { stock: { increment: reservation.quantity } },
      });
    } else {
      await tx.product.updateMany({
        where: { id: reservation.productId },
        data: { stock: { increment: reservation.quantity } },
      });
    }
  }
}

/**
 * Guarded release inside a caller-owned transaction. When reservation rows
 * exist, their RESERVED -> RELEASED transition is the single stock-restore
 * guard. Legacy orders without reservations use the guarded order transition
 * plus the order-item fallback.
 */
export async function releaseUnpaidOrderInTransaction(
  tx: any,
  orderNumber: string,
  options: ReleaseOrderOptions = {}
): Promise<boolean> {
  const order = await tx.order.findUnique({
    where: { orderNumber },
    include: { items: true, inventoryReservations: true },
  });

  if (!order || !canReleaseOrderStock(order)) return false;

  const released = await tx.order.updateMany({
    where: releaseUnpaidOrderWhere(order.id),
    data: { status: 'FAILED' },
  });

  if (released.count === 0) return false;

  await restoreReservedStock(tx, order);

  if (options.attemptStatus) {
    await tx.paymentAttempt.updateMany({
      where: {
        orderId: order.id,
        status: { in: ['CREATING', 'OPEN'] },
      },
      data: {
        status: options.attemptStatus,
        activeSlot: null,
        failureCode: options.failureCode ?? 'ORDER_RELEASED',
        lastError: null,
        lastSyncedAt: new Date(),
      },
    });
  }

  return true;
}

export async function cancelUnpaidOrderInTransaction(
  tx: any,
  orderNumber: string,
  userId: string
): Promise<CancelUnpaidResult> {
  const order = await tx.order.findUnique({
    where: { orderNumber },
    include: { items: true, inventoryReservations: true },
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

  await restoreReservedStock(tx, order);

  await tx.paymentAttempt.updateMany({
    where: {
      orderId: order.id,
      status: { in: ['CREATING', 'OPEN'] },
    },
    data: {
      status: 'CANCELLED',
      activeSlot: null,
      failureCode: 'ORDER_CANCELLED',
      lastError: null,
      lastSyncedAt: new Date(),
    },
  });

  return 'cancelled';
}
