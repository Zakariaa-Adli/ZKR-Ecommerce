import { ZkrMark } from '@/components/brand/zkr-mark';

export default function Loading() {
  return (
    <div className="min-h-[calc(100vh-68px)] flex items-center justify-center px-4">
      <div className="flex flex-col items-center gap-3">
        <div className="w-11 h-11 rounded-lg bg-secondary border border-border flex items-center justify-center">
          <ZkrMark size={24} />
        </div>
        <p className="text-xs text-muted-foreground">Loading ZKR Store</p>
      </div>
    </div>
  );
}
