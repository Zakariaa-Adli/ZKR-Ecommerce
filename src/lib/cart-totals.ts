/**
 * Shared checkout totals policy.
 *
 * The server prices orders from database product/variant rows, and the cart
 * and checkout summaries use this same pure calculation so the amount shown
 * to the customer always matches the amount sent to Stripe.
 *
 * Policy preserved from the existing server pricing: 10% tax, and free
 * shipping only when the subtotal is strictly greater than $100.00.
 */
export const TAX_RATE = 0.1;
export const FREE_SHIPPING_THRESHOLD_MINOR = 10000;
export const STANDARD_SHIPPING_MINOR = 1000;

export type CartTotalsLine = {
  unitPriceMinor: number;
  quantity: number;
};

export type CartTotalsMinor = {
  subtotalMinor: number;
  taxMinor: number;
  shippingMinor: number;
  totalMinor: number;
};

export function calculateCartTotalsMinor(
  lines: CartTotalsLine[]
): CartTotalsMinor {
  const subtotalMinor = lines.reduce((sum, line) => {
    const unit = Number.isSafeInteger(line.unitPriceMinor)
      ? line.unitPriceMinor
      : 0;
    const quantity = Number.isSafeInteger(line.quantity) ? line.quantity : 0;
    return sum + unit * quantity;
  }, 0);

  const taxMinor = Math.round(subtotalMinor * TAX_RATE);
  const shippingMinor =
    subtotalMinor > FREE_SHIPPING_THRESHOLD_MINOR
      ? 0
      : STANDARD_SHIPPING_MINOR;
  const totalMinor = subtotalMinor + taxMinor + shippingMinor;

  return { subtotalMinor, taxMinor, shippingMinor, totalMinor };
}

export function freeShippingRemainingMinor(subtotalMinor: number): number {
  if (!Number.isFinite(subtotalMinor)) return FREE_SHIPPING_THRESHOLD_MINOR + 1;
  if (subtotalMinor > FREE_SHIPPING_THRESHOLD_MINOR) return 0;
  return FREE_SHIPPING_THRESHOLD_MINOR + 1 - Math.max(0, subtotalMinor);
}
