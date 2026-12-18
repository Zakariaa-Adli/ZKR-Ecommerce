'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Loader2, XCircle } from 'lucide-react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { cancelOrder } from '@/services/order.service';

export function CancelOrderButton({ orderNumber }: { orderNumber: string }) {
  const router = useRouter();
  const [loading, setLoading] = useState(false);

  const handleCancel = async () => {
    if (loading) return;
    setLoading(true);
    try {
      await cancelOrder(orderNumber);
      toast.success('Unpaid order cancelled and reserved stock released.');
      router.refresh();
    } catch (error: any) {
      toast.error(error?.message || 'Could not cancel this order.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <Button
      type="button"
      variant="outline"
      onClick={handleCancel}
      disabled={loading}
    >
      {loading ? (
        <Loader2 className="w-4 h-4 animate-spin" />
      ) : (
        <XCircle className="w-4 h-4" />
      )}
      Cancel unpaid order
    </Button>
  );
}
