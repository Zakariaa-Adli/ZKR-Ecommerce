/**
 * Cart item ownership rules.
 *
 * A client-provided cart item id is never proof of ownership. Every mutation
 * is scoped by the authenticated user's cart id through the relation filter
 * below. The store interface keeps this logic testable without Prisma.
 */

export type CartItemStore = {
  updateMany(args: {
    where: Record<string, unknown>;
    data: Record<string, unknown>;
  }): Promise<{ count: number }>;
  deleteMany(args: {
    where: Record<string, unknown>;
  }): Promise<{ count: number }>;
};

export type CartMutationResult =
  | { success: true }
  | { success: false; error: string };

export function ownedCartItemWhere(userId: string, itemId: string) {
  return {
    id: itemId,
    cart: { userId },
  };
}

export async function updateOwnedCartItem(
  store: CartItemStore,
  userId: string,
  itemId: string,
  quantity: number
): Promise<CartMutationResult> {
  if (quantity <= 0) {
    return removeOwnedCartItem(store, userId, itemId);
  }

  const result = await store.updateMany({
    where: ownedCartItemWhere(userId, itemId),
    data: { quantity },
  });

  return result.count > 0
    ? { success: true }
    : { success: false, error: 'Cart item not found' };
}

export async function removeOwnedCartItem(
  store: CartItemStore,
  userId: string,
  itemId: string
): Promise<CartMutationResult> {
  const result = await store.deleteMany({
    where: ownedCartItemWhere(userId, itemId),
  });

  return result.count > 0
    ? { success: true }
    : { success: false, error: 'Cart item not found' };
}
