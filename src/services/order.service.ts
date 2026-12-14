'use server';

import { revalidatePath } from 'next/cache';
import { auth } from '@/lib/auth';
import prisma from '@/lib/prisma';
import { generateOrderNumber } from '@/lib/utils';
import { createCheckoutSession } from '@/lib/stripe';
import {
  mergeLineItems,
  stockGuardWhere,
} from '@/lib/order-policy';
import { UnauthorizedError, AppError } from '@/lib/auth-errors';
import { addressSchema } from '@/lib/validations';

export async function createOrder(data: {
  shippingAddress: any;
  billingAddress?: any;
  paymentMethod: string;
  notes?: string;
}) {
  const session = await auth();
  if (!session?.user?.id) throw new UnauthorizedError();

  const cart = await prisma.cart.findUnique({
    where: { userId: session.user.id },
    include: {
      items: {
        include: { product: true },
      },
      coupon: true,
    },
  });

  if (!cart || cart.items.length === 0) {
    throw new AppError('Cart is empty');
  }

  // Validate stock
  for (const item of cart.items) {
    if (item.product.stock < item.quantity) {
      throw new AppError(`Insufficient stock for ${item.product.name}`);
    }
  }

  const subtotal = cart.items.reduce(
    (sum: number, item: any) => sum + Number(item.product.price) * item.quantity,
    0
  );

  let discount = 0;
  if (cart.coupon) {
    if (cart.coupon.type === 'percentage') {
      discount = (subtotal * Number(cart.coupon.value)) / 100;
      if (cart.coupon.maxDiscount) {
        discount = Math.min(discount, Number(cart.coupon.maxDiscount));
      }
    } else if (cart.coupon.type === 'fixed') {
      discount = Number(cart.coupon.value);
    }
  }

  const tax = (subtotal - discount) * 0.1; // 10% tax
  const shipping = subtotal > 100 ? 0 : 10; // Free shipping over $100
  const total = subtotal - discount + tax + shipping;

  const order = await prisma.$transaction(async (tx: any) => {
    const newOrder = await tx.order.create({
      data: {
        orderNumber: generateOrderNumber(),
        userId: session.user!.id,
        paymentMethod: data.paymentMethod,
        subtotal,
        tax,
        shipping,
        discount,
        total,
        shippingAddress: data.shippingAddress,
        billingAddress: data.billingAddress || data.shippingAddress,
        notes: data.notes,
        couponId: cart.couponId,
        items: {
          create: cart.items.map((item: any) => ({
            productId: item.productId,
            variantId: item.variantId,
            name: item.product.name,
            sku: item.product.sku,
            quantity: item.quantity,
            price: item.product.price,
            total: Number(item.product.price) * item.quantity,
          })),
        },
      },
      include: { items: true },
    });

    // Atomic stock decrement: the database refuses the update when stock is
    // no longer sufficient, which rolls the whole transaction back.
    for (const item of cart.items) {
      const updated = await tx.product.updateMany({
        where: stockGuardWhere(item.productId, item.quantity),
        data: { stock: { decrement: item.quantity } },
      });

      if (updated.count === 0) {
        throw new AppError(`Insufficient stock for ${item.product.name}`);
      }
    }

    // Update coupon usage
    if (cart.couponId) {
      await tx.coupon.update({
        where: { id: cart.couponId },
        data: { usedCount: { increment: 1 } },
      });

      await tx.userCoupon.upsert({
        where: {
          userId_couponId: {
            userId: session.user!.id,
            couponId: cart.couponId,
          },
        },
        update: { usedAt: new Date() },
        create: {
          userId: session.user!.id,
          couponId: cart.couponId,
          usedAt: new Date(),
        },
      });
    }

    // Clear cart
    await tx.cartItem.deleteMany({ where: { cartId: cart.id } });
    await tx.cart.update({ where: { id: cart.id }, data: { couponId: null } });

    return newOrder;
  });

  // The confirmation email is sent by the Stripe webhook after a verified
  // payment. An unpaid order must not tell the customer it is confirmed.
  revalidatePath('/account/orders');
  revalidatePath('/cart');

  return { success: true, order };
}

/**
 * Creates a real order directly from the items the checkout page has
 * (the app's cart is a client-side/localStorage store, not the Prisma
 * Cart table used by createOrder above). Product prices/stock are always
 * re-read from the database — the client-supplied price is never trusted.
 * Mirrors createOrder's validation, transaction, stock-decrement and
 * confirmation-email behavior so both paths stay consistent.
 */
export async function createOrderFromItems(data: {
  items: Array<{ productId: string; variantId?: string; quantity: number }>;
  shippingAddress: any;
  billingAddress?: any;
  paymentMethod: string;
  notes?: string;
}) {
  const session = await auth();
  if (!session?.user?.id) throw new UnauthorizedError();

  // Merge duplicate lines and reject invalid quantities before touching the
  // database. The client cannot send a negative, fractional or huge quantity.
  const items = mergeLineItems(data.items);

  if (!items) {
    throw new AppError('One or more cart items are invalid');
  }

  const productIds = [...new Set(items.map((item) => item.productId))];
  const variantIds = [...new Set(items.map((item) => item.variantId).filter(Boolean))] as string[];

  const [products, variants] = await Promise.all([
    prisma.product.findMany({
      where: { id: { in: productIds }, isActive: true, deletedAt: null },
    }),
    variantIds.length > 0
      ? prisma.productVariant.findMany({ where: { id: { in: variantIds } } })
      : Promise.resolve([]),
  ]);

  const productMap = new Map<string, any>(products.map((p: any) => [p.id, p]));
  const variantMap = new Map<string, any>(variants.map((v: any) => [v.id, v]));

  // Resolves the effective price/stock/sku for a line item — the variant's
  // own values when one is selected, otherwise the base product's.
  const resolveLine = (item: { productId: string; variantId?: string | null }) => {
    const product = productMap.get(item.productId);
    const variant = item.variantId ? variantMap.get(item.variantId) : null;
    return { product, variant };
  };

  for (const item of items) {
    const { product, variant } = resolveLine(item);
    if (!product) {
      throw new AppError('One or more items in your cart are no longer available');
    }
    if (item.variantId && (!variant || variant.productId !== item.productId)) {
      throw new AppError(`The selected option for ${product.name} is no longer available`);
    }
    if (item.quantity < 1) {
      throw new AppError('Invalid item quantity');
    }
    const availableStock = variant ? variant.stock : product.stock;
    if (availableStock < item.quantity) {
      throw new AppError(`Insufficient stock for ${product.name}${variant ? ` (${variant.name})` : ''}`);
    }
  }

  const subtotal = items.reduce((sum, item) => {
    const { product, variant } = resolveLine(item);
    const unitPrice = variant ? Number(variant.price) : Number(product!.price);
    return sum + unitPrice * item.quantity;
  }, 0);

  const tax = subtotal * 0.1; // 10% tax — matches createOrder above
  const shipping = subtotal > 100 ? 0 : 10; // Free shipping over $100
  const total = subtotal + tax + shipping;

  const order = await prisma.$transaction(async (tx: any) => {
    const newOrder = await tx.order.create({
      data: {
        orderNumber: generateOrderNumber(),
        userId: session.user!.id,
        paymentMethod: data.paymentMethod,
        subtotal,
        tax,
        shipping,
        discount: 0,
        total,
        shippingAddress: data.shippingAddress,
        billingAddress: data.billingAddress || data.shippingAddress,
        notes: data.notes,
        items: {
          create: items.map((item) => {
            const { product, variant } = resolveLine(item);
            const unitPrice = variant ? Number(variant.price) : Number(product!.price);
            return {
              productId: item.productId,
              variantId: item.variantId,
              name: variant ? `${product!.name} — ${variant.name}` : product!.name,
              sku: variant ? variant.sku : product!.sku,
              quantity: item.quantity,
              price: unitPrice,
              total: unitPrice * item.quantity,
            };
          }),
        },
      },
      include: { items: true },
    });

    // Atomic decrement. A concurrent order that took the last unit makes
    // this update affect zero rows, and the transaction rolls back instead
    // of overselling.
    for (const item of items) {
      const updated = item.variantId
        ? await tx.productVariant.updateMany({
            where: stockGuardWhere(item.variantId, item.quantity),
            data: { stock: { decrement: item.quantity } },
          })
        : await tx.product.updateMany({
            where: stockGuardWhere(item.productId, item.quantity),
            data: { stock: { decrement: item.quantity } },
          });

      if (updated.count === 0) {
        const { product, variant } = resolveLine(item);
        throw new AppError(
          `Insufficient stock for ${product?.name ?? 'an item'}${variant ? ` (${variant.name})` : ''}`
        );
      }
    }

    return newOrder;
  });

  // Confirmation is sent only after the webhook confirms payment.
  revalidatePath('/account/orders');
  revalidatePath('/cart');

  return { success: true, order };
}

export async function getOrders(page = 1, limit = 10) {
  const session = await auth();
  if (!session?.user?.id) throw new UnauthorizedError();

  const [orders, total] = await Promise.all([
    prisma.order.findMany({
      where: { userId: session.user.id },
      orderBy: { createdAt: 'desc' },
      skip: (page - 1) * limit,
      take: limit,
      include: {
        items: { take: 3 },
        _count: { select: { items: true } },
      },
    }),
    prisma.order.count({ where: { userId: session.user.id } }),
  ]);

  return {
    orders,
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
    },
  };
}

/**
 * Public order lookup for the /track-order page — no login required.
 * Authorization is done by matching the provided email against the order's
 * own account email instead of a session, so a guest can check status
 * without signing in, but can't look up someone else's order by guessing
 * an order number alone.
 */
export async function trackOrderPublic(orderNumber: string, email: string) {
  const order = await prisma.order.findUnique({
    where: { orderNumber },
    include: {
      user: { select: { email: true } },
      items: {
        include: { product: { include: { images: { take: 1 } } } },
      },
    },
  });

  if (!order || order.user.email.toLowerCase() !== email.trim().toLowerCase()) {
    throw new AppError('No matching order found for that order number and email.', 404);
  }

  return order;
}

export async function getOrder(orderNumber: string) {
  const session = await auth();
  if (!session?.user?.id) throw new UnauthorizedError();

  const order = await prisma.order.findUnique({
    where: { orderNumber },
    include: {
      items: {
        include: { product: { include: { images: { take: 1 } } } },
      },
      invoices: true,
    },
  });

  if (!order || order.userId !== session.user.id) {
    throw new AppError('Order not found', 404);
  }

  return order;
}

export async function cancelOrder(orderNumber: string) {
  const session = await auth();
  if (!session?.user?.id) throw new UnauthorizedError();

  const order = await prisma.order.findUnique({
    where: { orderNumber },
    include: { items: true },
  });

  if (!order || order.userId !== session.user.id) {
    throw new AppError('Order not found', 404);
  }

  if (!['PENDING', 'CONFIRMED'].includes(order.status)) {
    throw new AppError('Order cannot be cancelled');
  }

  await prisma.$transaction(async (tx: any) => {
    await tx.order.update({
      where: { id: order.id },
      data: { status: 'CANCELLED' },
    });

    // Restore stock
    for (const item of order.items) {
      await tx.product.update({
        where: { id: item.productId },
        data: { stock: { increment: item.quantity } },
      });
    }
  });

  revalidatePath('/account/orders');
  return { success: true };
}

export async function createPaymentIntent(orderId: string) {
  const session = await auth();
  if (!session?.user?.id) throw new UnauthorizedError();

  const order = await prisma.order.findUnique({
    where: { id: orderId, userId: session.user.id },
  });

  if (!order) throw new AppError('Order not found', 404);

  const checkoutSession = await createCheckoutSession({
    orderId: order.orderNumber,
    email: session.user.email!,
    amount: Number(order.total),
    currency: order.currency,
    customerName: session.user.name || undefined,
  });

  return { success: true, url: checkoutSession.url };
}