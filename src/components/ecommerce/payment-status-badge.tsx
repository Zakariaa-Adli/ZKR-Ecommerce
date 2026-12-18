import { Badge } from '@/components/ui/badge';
import type { BadgeProps } from '@/components/ui/badge';

const PAYMENT_STATUS_MAP: Record<
  string,
  { label: string; variant: BadgeProps['variant'] }
> = {
  PENDING: { label: 'Payment pending', variant: 'warning' },
  PAID: { label: 'Paid', variant: 'success' },
  PARTIALLY_REFUNDED: { label: 'Partially refunded', variant: 'secondary' },
  REFUNDED: { label: 'Refunded', variant: 'outline' },
  FAILED: { label: 'Payment failed', variant: 'destructive' },
};

export function PaymentStatusBadge({ status }: { status: string }) {
  const entry =
    PAYMENT_STATUS_MAP[status] || {
      label: status,
      variant: 'outline' as const,
    };

  return (
    <Badge variant={entry.variant} size="sm">
      {entry.label}
    </Badge>
  );
}
