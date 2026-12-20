'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';

import { adminUpdateOrderStatus } from '@/services/admin-order.service';
import { ADMIN_FULFILLMENT_TRANSITIONS } from '@/lib/order-transition-policy';

const selectClass =
  'flex h-10 rounded-xl border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50';

export function OrderStatusControl({
  orderNumber,
  status,
  paymentStatus,
  paymentMethod,
}: {
  orderNumber: string;
  status: string;
  paymentStatus: string;
  paymentMethod?: string;
}) {
  const router = useRouter();
  const [loading, setLoading] = useState(false);

  const canFulfill =
    ['PAID', 'PARTIALLY_REFUNDED'].includes(paymentStatus) ||
    (paymentMethod === 'demo' && paymentStatus === 'PENDING');
  const allowed = canFulfill
    ? ADMIN_FULFILLMENT_TRANSITIONS[status] ?? []
    : [];

  const handleChange = async (next: string) => {
    if (!next) return;
    setLoading(true);
    try {
      await adminUpdateOrderStatus(orderNumber, next);
      toast.success(`Order marked as ${next.toLowerCase()}`);
      router.refresh();
    } catch (err: any) {
      toast.error(err?.message || 'Could not update order status');
    } finally {
      setLoading(false);
    }
  };

  if (allowed.length === 0) {
    return (
      <span className="text-xs text-muted-foreground">
        No fulfillment action available
      </span>
    );
  }

  return (
    <div className="flex items-center gap-2">
      <select
        className={selectClass}
        value=""
        disabled={loading}
        aria-label="Update fulfillment status"
        onChange={(e) => handleChange(e.target.value)}
      >
        <option value="" disabled>
          Move fulfillment to...
        </option>
        {allowed.map((opt) => (
          <option key={opt} value={opt}>
            {opt.charAt(0) + opt.slice(1).toLowerCase()}
          </option>
        ))}
      </select>
      {loading && <Loader2 className="w-4 h-4 animate-spin text-muted-foreground" />}
    </div>
  );
}
