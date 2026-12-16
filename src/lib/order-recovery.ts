import prisma from '@/lib/prisma';
import {
  cancelUnpaidOrderInTransaction,
  releaseUnpaidOrderInTransaction,
  restoreOrderStock,
  type CancelUnpaidResult,
} from './order-recovery-core';

export {
  cancelUnpaidOrderInTransaction,
  releaseUnpaidOrderInTransaction,
  restoreOrderStock,
};
export type { CancelUnpaidResult };

/**
 * Order recovery helpers.
 *
 * Every stock restore is guarded by a conditional order transition. When
 * InventoryReservation rows exist, the RESERVED -> RELEASED transition is the
 * stock-restore guard. Legacy orders without reservations use item fallback.
 */

export async function releaseUnpaidOrder(orderNumber: string): Promise<boolean> {
  return prisma.$transaction((tx: any) =>
    releaseUnpaidOrderInTransaction(tx, orderNumber, {
      attemptStatus: 'FAILED',
      failureCode: 'ORDER_RELEASED',
    })
  );
}

export async function cancelUnpaidOrderForUser(
  orderNumber: string,
  userId: string
): Promise<CancelUnpaidResult> {
  return prisma.$transaction((tx: any) =>
    cancelUnpaidOrderInTransaction(tx, orderNumber, userId)
  );
}
