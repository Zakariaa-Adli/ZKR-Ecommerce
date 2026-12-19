import type { Metadata, Viewport } from "next";

import { ThemeProvider } from "@/components/providers/theme-provider";
import { AuthProvider } from "@/components/providers/auth-provider";
import { QueryProvider } from "@/components/providers/query-provider";
import { WishlistSync } from "@/components/providers/wishlist-sync";

import { SiteShell } from "@/components/layout/site-shell";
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
              <SiteShell>{children}</SiteShell>
              <Toaster />
            </QueryProvider>
          </AuthProvider>
        </ThemeProvider>
      </body>
    </html>
  );
}
