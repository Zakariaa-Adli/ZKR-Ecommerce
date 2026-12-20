'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Loader2, Save } from 'lucide-react';
import { toast } from 'sonner';

import { adminUpdateProductStock } from '@/services/admin-inventory.service';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

export function StockControl({
  productId,
  productName,
  stock,
}: {
  productId: string;
  productName: string;
  stock: number;
}) {
  const router = useRouter();
  const [value, setValue] = useState(String(stock));
  const [loading, setLoading] = useState(false);

  const handleSave = async () => {
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed < 0) {
      toast.error('Enter a whole number of 0 or more.');
      return;
    }

    setLoading(true);
    try {
      await adminUpdateProductStock(productId, parsed);
      toast.success(`Stock updated for ${productName}`);
      router.refresh();
    } catch (err: any) {
      toast.error(err?.message || 'Could not update stock');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="flex items-center gap-2">
      <Input
        type="number"
        min={0}
        step={1}
        value={value}
        onChange={(e) => setValue(e.target.value)}
        disabled={loading}
        aria-label={`Stock for ${productName}`}
        className="h-9 w-24"
      />
      <Button
        type="button"
        size="sm"
        variant="outline"
        onClick={handleSave}
        disabled={loading || value === String(stock)}
      >
        {loading ? (
          <Loader2 className="w-3.5 h-3.5 animate-spin" />
        ) : (
          <Save className="w-3.5 h-3.5" />
        )}
        Save
      </Button>
    </div>
  );
}
