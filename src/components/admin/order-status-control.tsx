'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';

import { adminUpdateOrderStatus } from '@/services/admin-order.service';

const STATUS_OPTIONS = [
  'PENDING',
  'CONFIRMED',
  'PROCESSING',
  'SHIPPED',
  'DELIVERED',
  'CANCELLED',
  'REFUNDED',
  'FAILED',
];

const selectClass =
  'flex h-10 rounded-xl border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50';

export function OrderStatusControl({
  orderNumber,
  status,
}: {
  orderNumber: string;
  status: string;
}) {
  const router = useRouter();
  const [value, setValue] = useState(status);
  const [loading, setLoading] = useState(false);

  const handleChange = async (next: string) => {
    const previous = value;
    setValue(next);
    setLoading(true);
    try {
      await adminUpdateOrderStatus(orderNumber, next);
      toast.success(`Order marked as ${next.toLowerCase()}`);
      router.refresh();
    } catch (err: any) {
      setValue(previous);
      toast.error(err?.message || 'Could not update order status');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="flex items-center gap-2">
      <select
        className={selectClass}
        value={value}
        disabled={loading}
        onChange={(e) => handleChange(e.target.value)}
      >
        {STATUS_OPTIONS.map((opt) => (
          <option key={opt} value={opt}>
            {opt.charAt(0) + opt.slice(1).toLowerCase()}
          </option>
        ))}
      </select>
      {loading && <Loader2 className="w-4 h-4 animate-spin text-muted-foreground" />}
    </div>
  );
}
