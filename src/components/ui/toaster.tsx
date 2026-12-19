'use client';

import { useEffect } from 'react';
import { Toaster as SonnerToaster } from 'sonner';
import { useTheme } from 'next-themes';

export function Toaster() {
  const { theme } = useTheme();

  // Sonner renders an <ol> whose children carry role="status"; mark the
  // container as presentational so assistive tech does not treat it as a list.
  useEffect(() => {
    const markToasters = () => {
      document
        .querySelectorAll<HTMLElement>('ol[data-sonner-toaster]')
        .forEach((element) => {
          if (element.getAttribute('role') !== 'presentation') {
            element.setAttribute('role', 'presentation');
          }
        });
    };
    markToasters();
    const observer = new MutationObserver(markToasters);
    observer.observe(document.body, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, []);

  return (
    <SonnerToaster
      theme={theme as 'light' | 'dark' | 'system'}
      position="top-right"
      toastOptions={{
        style: {
          background: 'hsl(var(--background))',
          border: '1px solid hsl(var(--border))',
          color: 'hsl(var(--foreground))',
        },
      }}
      richColors
      closeButton
    />
  );
}