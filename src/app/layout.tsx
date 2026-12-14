import type { Metadata, Viewport } from "next";

import { ThemeProvider } from "@/components/providers/theme-provider";
import { AuthProvider } from "@/components/providers/auth-provider";
import { QueryProvider } from "@/components/providers/query-provider";
import { WishlistSync } from "@/components/providers/wishlist-sync";

import { Navbar } from "@/components/layout/navbar";
import { ScrollProgress } from "@/components/layout/scroll-progress";
import { Footer } from "@/components/layout/footer";
import { Toaster } from "@/components/ui/toaster";

import "./globals.css";

export const metadata: Metadata = {
  metadataBase: new URL(process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000"),
  title: {
    default: "ZKR Store",
    template: "%s | ZKR Store",
  },
  description:
    "ZKR Store — Curated technology, audio, home, and everyday lifestyle essentials with fast shipping and secure checkout.",
  keywords: [
    "ZKR Store",
    "ZKR",
    "electronics",
    "audio",
    "lifestyle",
    "online store",
  ],
  authors: [
    {
      name: "ZKR Store",
    },
  ],
  creator: "ZKR Store",
  openGraph: {
    title: "ZKR Store",
    description:
      "Curated technology, audio, home, and everyday lifestyle essentials.",
    type: "website",
    locale: "en_US",
    siteName: "ZKR Store",
    images: ["/og-image.jpg"],
  },
  robots: {
    index: true,
    follow: true,
  },
};

export const viewport: Viewport = {
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#FAF8F5" },
    { media: "(prefers-color-scheme: dark)", color: "#0D1117" },
  ],
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="anonymous" />
        {/* eslint-disable-next-line @next/next/no-page-custom-font */}
        <link
          rel="stylesheet"
          href="https://fonts.googleapis.com/css2?family=Instrument+Serif:ital@0;1&family=JetBrains+Mono:wght@400;500&family=Plus+Jakarta+Sans:wght@400;500;600;700&display=swap"
        />
      </head>
      <body className="min-h-screen bg-background">
        <ThemeProvider>
          <AuthProvider>
            <QueryProvider>
              <WishlistSync />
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

              <Toaster />
            </QueryProvider>
          </AuthProvider>
        </ThemeProvider>
      </body>
    </html>
  );
}
