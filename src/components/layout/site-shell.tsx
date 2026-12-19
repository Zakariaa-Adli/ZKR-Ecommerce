'use client';

import { usePathname } from 'next/navigation';

import { Navbar } from '@/components/layout/navbar';
import { ScrollProgress } from '@/components/layout/scroll-progress';
import { Footer } from '@/components/layout/footer';

/**
 * Storefront chrome (navbar, skip link, footer) is hidden on /admin routes so
 * the admin layout keeps its own sidebar, top bar and main landmark.
 */
export function SiteShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const isAdmin = pathname?.startsWith('/admin') ?? false;

  if (isAdmin) {
    return <>{children}</>;
  }

  return (
    <>
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-[100] focus:rounded-lg focus:bg-primary focus:px-4 focus:py-2 focus:text-sm focus:font-medium focus:text-primary-foreground focus:outline-none focus:ring-2 focus:ring-ring"
      >
        Skip to content
      </a>

      <ScrollProgress />
      <Navbar />

      <main id="main-content" className="pt-[68px] min-h-screen">
        {children}
      </main>

      <Footer />
    </>
  );
}
