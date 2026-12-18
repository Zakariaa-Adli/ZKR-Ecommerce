'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Loader2, RotateCcw } from 'lucide-react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { moneyToMinorUnits } from '@/lib/checkout-idempotency';

export function RefundControl({
  orderNumber,
  paymentStatus,
}: {
  orderNumber: string;
  paymentStatus: string;
}) {
  const router = useRouter();
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState('');
  const [loading, setLoading] = useState(false);
  // Keep one idempotency key for this form intent. Retrying an uncertain
  // response reuses the key; a completed refund resets the key.
  const [idempotencyKey, setIdempotencyKey] = useState(() =>
    crypto.randomUUID()
  );

  if (!['PAID', 'PARTIALLY_REFUNDED'].includes(paymentStatus)) {
    return (
      <p className="text-sm text-muted-foreground">
        Refunds are available only for paid or partially refunded orders.
      </p>
    );
  }

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (loading) return;

    const amountMinor = moneyToMinorUnits(amount.trim());
    if (!amountMinor || amountMinor <= 0) {
      toast.error('Enter a valid positive refund amount.');
      return;
    }

    setLoading(true);
    try {
      const response = await fetch('/api/admin/refunds', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          orderNumber,
          amountMinor,
          currency: 'USD',
          reason: reason.trim() || undefined,
          idempotencyKey,
        }),
      });
      const result = await response.json().catch(() => ({}));
      if (response.ok && result?.ok) {
        toast.success(
          result.refund?.status === 'SUCCEEDED'
            ? 'Refund processed.'
            : 'Refund submitted. Status will update after Stripe confirmation.'
        );
        setAmount('');
        setReason('');
        setIdempotencyKey(crypto.randomUUID());
        router.refresh();
        return;
      }
      toast.error(result?.error || 'Refund request failed.');
    } catch {
      toast.error(
        'Refund request outcome is uncertain. Retry with the same form before starting a new refund.'
      );
    } finally {
      setLoading(false);
    }
  };

  return (
    <form onSubmit={handleSubmit} className="space-y-3">
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor="refund-amount">Amount (USD)</Label>
          <Input
            id="refund-amount"
            inputMode="decimal"
            placeholder="10.00"
            value={amount}
            onChange={(event) => setAmount(event.target.value)}
            disabled={loading}
            required
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="refund-reason">Reason (optional)</Label>
          <Input
            id="refund-reason"
            placeholder="Returned item, goodwill..."
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            maxLength={300}
            disabled={loading}
          />
        </div>
      </div>
      <Button type="submit" variant="outline" disabled={loading}>
        {loading ? (
          <Loader2 className="w-4 h-4 animate-spin" />
        ) : (
          <RotateCcw className="w-4 h-4" />
        )}
        Request refund
      </Button>
      <p className="text-xs text-muted-foreground">
        Refunds are sent to Stripe Test Mode only in test environments. The
        server validates the remaining refundable balance.
      </p>
    </form>
  );
}
