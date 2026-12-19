'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';

/**
 * While the success page is in the neutral "processing" state, refresh the
 * server component a few times so a quickly arriving webhook updates the page.
 * It never treats the URL as proof of payment; it only re-reads the server.
 */
export function SuccessAutoRefresh() {
  const router = useRouter();

  useEffect(() => {
    let attempts = 0;
    const interval = window.setInterval(() => {
      attempts += 1;
      if (attempts > 10) {
        window.clearInterval(interval);
        return;
      }
      router.refresh();
    }, 3000);

    return () => window.clearInterval(interval);
  }, [router]);

  return null;
}
