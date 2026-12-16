'use server';

import { revalidatePath } from 'next/cache';
import { requirePermission } from '@/lib/authz';
import { executeAdminRefund } from '@/lib/admin-refund';
import { createPrismaRefundRepository } from '@/lib/refund-repository';
import { stripeRefundAdapter } from '@/lib/stripe';
import type { RequestRefundResult } from '@/lib/refund-service';

export async function adminRequestRefund(
  input: unknown
): Promise<RequestRefundResult> {
  const result = await executeAdminRefund(
    {
      authorize: async () => {
        const actor = await requirePermission('refunds:write');
        return { id: actor.id, role: actor.role };
      },
      repository: createPrismaRefundRepository(),
      stripe: stripeRefundAdapter,
      now: () => new Date(),
    },
    input
  );

  if (result.ok) {
    revalidatePath('/admin/orders');
    revalidatePath('/account/orders');
  }
  return result;
}
