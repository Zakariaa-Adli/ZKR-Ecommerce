import type { LineInput } from './order-policy';
import {
  formatMinorUnits,
  moneyToMinorUnits,
} from './checkout-idempotency';
import { CheckoutRequestError } from './checkout-types';
import { calculateCartTotalsMinor } from './cart-totals';

export type PricingProduct = {
  id: string;
  name: string;
  sku: string;
  price: unknown;
  stock: number;
};

export type PricingVariant = {
  id: string;
  productId: string;
  name: string;
  sku: string;
  price: unknown;
  stock: number;
};

export type PricedCheckoutLine = {
  productId: string;
  variantId: string | null;
  name: string;
  sku: string;
  quantity: number;
  unitPriceMinor: number;
  lineTotalMinor: number;
};

export type PricedCheckout = {
  lines: PricedCheckoutLine[];
  subtotalMinor: number;
  taxMinor: number;
  shippingMinor: number;
  discountMinor: 0;
  totalMinor: number;
  currency: 'USD';
};

/**
 * Calculates all order totals server-side from trusted product/variant rows.
 * Client-provided prices, names and totals are never accepted.
 *
 * Existing policy is preserved: 10% tax, free shipping when subtotal > $100,
 * otherwise $10 shipping. Money is calculated in integer minor units.
 */
export function priceCheckoutLines(
  items: LineInput[],
  products: PricingProduct[],
  variants: PricingVariant[]
): PricedCheckout {
  const productMap = new Map(products.map((product) => [product.id, product]));
  const variantMap = new Map(variants.map((variant) => [variant.id, variant]));

  const lines: PricedCheckoutLine[] = [];

  for (const item of items) {
    const product = productMap.get(item.productId);
    if (!product) {
      throw new CheckoutRequestError(
        'One or more items in your cart are no longer available',
        400,
        'ITEM_UNAVAILABLE'
      );
    }

    const variant = item.variantId ? variantMap.get(item.variantId) : null;
    if (item.variantId && (!variant || variant.productId !== item.productId)) {
      throw new CheckoutRequestError(
        `The selected option for ${product.name} is no longer available`,
        400,
        'ITEM_UNAVAILABLE'
      );
    }

    if (
      typeof item.quantity !== 'number' ||
      !Number.isInteger(item.quantity) ||
      item.quantity < 1
    ) {
      throw new CheckoutRequestError('Invalid item quantity', 400, 'INVALID_ITEM');
    }

    const availableStock = variant ? variant.stock : product.stock;
    if (availableStock < item.quantity) {
      throw new CheckoutRequestError(
        `Insufficient stock for ${product.name}${variant ? ` (${variant.name})` : ''}`,
        400,
        'INSUFFICIENT_STOCK'
      );
    }

    const unitPriceMinor = moneyToMinorUnits(
      variant ? variant.price : product.price
    );
    if (unitPriceMinor === null || unitPriceMinor < 0) {
      throw new CheckoutRequestError(
        'Invalid product price',
        500,
        'INVALID_PRICE'
      );
    }

    lines.push({
      productId: item.productId,
      variantId: item.variantId ?? null,
      name: variant ? `${product.name} — ${variant.name}` : product.name,
      sku: variant ? variant.sku : product.sku,
      quantity: item.quantity,
      unitPriceMinor,
      lineTotalMinor: unitPriceMinor * item.quantity,
    });
  }

  const { subtotalMinor, taxMinor, shippingMinor, totalMinor } =
    calculateCartTotalsMinor(
      lines.map((line) => ({
        unitPriceMinor: line.unitPriceMinor,
        quantity: line.quantity,
      }))
    );

  return {
    lines,
    subtotalMinor,
    taxMinor,
    shippingMinor,
    discountMinor: 0,
    totalMinor,
    currency: 'USD',
  };
}

export function decimalAmount(minor: number): string {
  return formatMinorUnits(minor);
}
