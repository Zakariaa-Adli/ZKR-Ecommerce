'use client';

import { useEffect } from 'react';
import Link from 'next/link';
import { Button } from '@/components/ui/button';
import { ZkrMark } from '@/components/brand/zkr-mark';

export default function Error({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error('Application error:', error);
  }, [error]);

  return (
    <div className="min-h-[calc(100vh-68px)] flex items-center justify-center px-4 py-16">
      <div className="max-w-md w-full text-center space-y-5 rounded-xl border border-border bg-card p-8 shadow-premium">
        <div className="mx-auto w-12 h-12 rounded-lg bg-secondary border border-border flex items-center justify-center">
          <ZkrMark size={26} />
        </div>

        <div className="space-y-1.5">
          <h1 className="font-editorial text-3xl text-foreground">
            Something went wrong
          </h1>
          <p className="text-sm text-muted-foreground">
            An unexpected error interrupted this page. Try reloading, or return to the storefront.
          </p>
        </div>

        <div className="flex flex-wrap items-center justify-center gap-3 pt-2">
          <Button onClick={reset}>Try again</Button>
          <Button variant="outline" asChild>
            <Link href="/">Return home</Link>
          </Button>
        </div>
      </div>
    </div>
  );
}
