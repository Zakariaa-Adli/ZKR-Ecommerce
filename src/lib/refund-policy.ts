export type MoneyInput = string | number | { toString(): string };

/**
 * Converts a stored Decimal/string/number into exact integer minor units
 * without floating point multiplication. Rejects negative, fractional-cent or
 * non-numeric values.
 */
export function moneyToMinorUnits(value: MoneyInput): number | null {
  const text = String(value).trim();
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(text);
  if (!match) return null;
  const whole = Number(match[1]);
  const fraction = (match[2] ?? '').padEnd(2, '0');
  const minor = whole * 100 + Number(fraction || '0');
  if (!Number.isSafeInteger(minor) || minor < 0) return null;
  return minor;
}

export type RefundAmountOrder = {
  paymentStatus: string;
  total: MoneyInput;
  amountRefundedMinor: number;
};

export type RefundAmountDecision =
  | { ok: true; remainingMinor: number; isFullRefund: boolean }
  | {
      ok: false;
      reason:
        | 'ORDER_NOT_REFUNDABLE'
        | 'INVALID_AMOUNT'
        | 'EXCEEDS_REMAINING'
        | 'PENDING_REFUND_EXISTS';
    };

/**
 * Validates a requested refund amount against the captured order total,
 * already-refunded minor units and other pending refund requests. This must be
 * checked inside the same database transaction that creates the Refund row.
 */
export function validateRefundAmount(
  order: RefundAmountOrder,
  pendingMinor: number,
  amountMinor: number
): RefundAmountDecision {
  if (
    !['PAID', 'PARTIALLY_REFUNDED'].includes(order.paymentStatus)
  ) {
    return { ok: false, reason: 'ORDER_NOT_REFUNDABLE' };
  }

  if (
    !Number.isInteger(amountMinor) ||
    !Number.isSafeInteger(amountMinor) ||
    amountMinor <= 0
  ) {
    return { ok: false, reason: 'INVALID_AMOUNT' };
  }

  const orderTotalMinor = moneyToMinorUnits(order.total);
  if (orderTotalMinor === null || orderTotalMinor <= 0) {
    return { ok: false, reason: 'INVALID_AMOUNT' };
  }

  const alreadyRefunded = Math.max(0, order.amountRefundedMinor || 0);
  if (pendingMinor < 0 || !Number.isSafeInteger(pendingMinor)) {
    return { ok: false, reason: 'INVALID_AMOUNT' };
  }

  const remainingMinor = orderTotalMinor - alreadyRefunded - pendingMinor;
  if (amountMinor > remainingMinor) {
    return { ok: false, reason: 'EXCEEDS_REMAINING' };
  }

  return {
    ok: true,
    remainingMinor: remainingMinor - amountMinor,
    isFullRefund: alreadyRefunded + pendingMinor + amountMinor === orderTotalMinor,
  };
}

export type StripeRefundStatus = 'pending' | 'succeeded' | 'failed' | 'canceled';

export function mapStripeRefundStatus(status: string | null | undefined):
  | 'PENDING'
  | 'SUCCEEDED'
  | 'FAILED'
  | 'CANCELED'
  | null {
  if (status === 'succeeded') return 'SUCCEEDED';
  if (status === 'failed') return 'FAILED';
  if (status === 'canceled') return 'CANCELED';
  if (status === 'pending' || status === 'requires_action') return 'PENDING';
  return null;
}
