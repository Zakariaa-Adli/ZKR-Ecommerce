'use client';

import Link from 'next/link';
import Image from 'next/image';

import {
  Mail,
  Lock,
  Truck,
  RotateCcw,
  ArrowUp,
} from 'lucide-react';

import {
  SiX,
  SiWhatsapp,
  SiGithub,
  SiVisa,
  SiMastercard,
  SiPaypal,
  SiApplepay,
} from 'react-icons/si';

import { Button } from '@/components/ui/button';

const footerLinks = {
  shop: [
    { href: '/products', label: 'All products' },
    { href: '/categories', label: 'Categories' },
    { href: '/products?featured=true', label: 'Featured' },
    { href: '/products?new=true', label: 'New arrivals' },
    { href: '/products?sale=true', label: 'On sale' },
  ],

  company: [
    { href: '/about', label: 'About' },
    { href: '/careers', label: 'Careers' },
    { href: '/blog', label: 'Journal' },
    { href: '/contact', label: 'Contact' },
  ],

  support: [
    { href: '/help', label: 'Help center' },
    { href: '/faq', label: 'FAQ' },
    { href: '/shipping', label: 'Shipping' },
    { href: '/returns', label: 'Returns' },
    { href: '/refund', label: 'Refund policy' },
    { href: '/track-order', label: 'Track order' },
  ],

  legal: [
    { href: '/privacy', label: 'Privacy policy' },
    { href: '/terms', label: 'Terms of service' },
    { href: '/cookies', label: 'Cookie policy' },
  ],
};

const socialLinks = [
  { label: 'X', href: 'https://x.com/zkr_ad', icon: SiX },
  { label: 'WhatsApp', href: 'https://wa.me/212657516301', icon: SiWhatsapp },
  { label: 'GitHub', href: 'https://github.com/zr7791474-blip', icon: SiGithub },
  {
    label: 'Email',
    href: 'mailto:zr7791474@gmail.com?subject=Project%20Inquiry&body=Hello%20Zakaria',
    icon: Mail,
  },
];

const paymentIcons = [SiVisa, SiMastercard, SiPaypal, SiApplepay];

const trustBadges = [
  { icon: Lock, label: 'Encrypted checkout' },
  { icon: Truck, label: 'Tracked shipping' },
  { icon: RotateCcw, label: '30-day returns' },
];

export function Footer() {
  return (
    <footer className="border-t border-border bg-card">
      <div className="container mx-auto px-4 py-14">
        <div className="grid grid-cols-2 md:grid-cols-5 gap-10">
          {/* Brand */}
          <div className="col-span-2 md:col-span-1">
            <Link href="/" className="flex items-center gap-2.5 mb-3 group w-fit">
              <div className="relative h-8 w-8 rounded-lg bg-secondary border border-border p-1 transition-colors group-hover:border-foreground/30">
                <Image
                  src="/logo.png"
                  alt="ZKR E-Commerce"
                  width={24}
                  height={24}
                  className="h-full w-full object-contain rounded"
                />
              </div>
              <span className="font-semibold text-base tracking-tight text-foreground">
                ZKR Store
              </span>
            </Link>

            <p className="text-sm text-muted-foreground mb-5 leading-relaxed max-w-[22ch]">
              Curated everyday objects, electronics, and essentials with transparent pricing.
            </p>

            <div className="flex flex-wrap gap-2">
              {socialLinks.map((social) => {
                const Icon = social.icon;
                return (
                  <a
                    key={social.label}
                    href={social.href}
                    target="_blank"
                    rel="noopener noreferrer"
                    aria-label={social.label}
                    className="w-8 h-8 rounded-lg bg-secondary border border-border flex items-center justify-center text-muted-foreground hover:text-foreground hover:border-foreground/30 transition-colors"
                  >
                    <Icon className="w-3.5 h-3.5" />
                  </a>
                );
              })}
            </div>
          </div>

          {/* Footer Columns */}
          {Object.entries(footerLinks).map(([title, links]) => (
            <div key={title}>
              <h3 className="font-medium mb-4 text-sm capitalize text-foreground">
                {title}
              </h3>

              <ul className="space-y-2.5">
                {links.map((link) => (
                  <li key={link.href}>
                    <Link
                      href={link.href}
                      className="text-sm text-muted-foreground hover:text-foreground transition-colors"
                    >
                      {link.label}
                    </Link>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>

        {/* Newsletter */}
        <div className="mt-12 rounded-xl border border-border bg-secondary/50 p-6 md:p-8">
          <div className="flex flex-col md:flex-row items-start md:items-center justify-between gap-6">
            <div>
              <h3 className="font-semibold text-base mb-1 text-foreground">
                Product dispatches
              </h3>
              <p className="text-sm text-muted-foreground">
                Restocks and new catalog additions, sent occasionally.
              </p>
            </div>

            <form
              className="flex flex-col sm:flex-row w-full md:w-auto gap-2.5"
              onSubmit={(e) => e.preventDefault()}
            >
              <label htmlFor="footer-newsletter" className="sr-only">
                Email address
              </label>
              <input
                id="footer-newsletter"
                type="email"
                placeholder="you@example.com"
                className="w-full sm:w-64 min-w-0 px-3.5 h-10 rounded-lg bg-background border border-input text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2"
              />
              <Button type="submit" className="w-full sm:w-auto sm:shrink-0">
                Subscribe
              </Button>
            </form>
          </div>
        </div>

        {/* Bottom */}
        <div className="mt-10 pt-6 border-t border-border flex flex-col md:flex-row items-center justify-between gap-5 text-sm text-muted-foreground">
          <p>© 2026 ZKR Store. All rights reserved.</p>

          <div className="flex flex-wrap items-center justify-center gap-6">
            {trustBadges.map((badge) => (
              <span key={badge.label} className="flex items-center gap-1.5 text-xs">
                <badge.icon className="w-3.5 h-3.5 text-primary" />
                {badge.label}
              </span>
            ))}
          </div>

          <div className="flex items-center gap-2">
            {paymentIcons.map((Icon, i) => (
              <div
                key={i}
                className="h-7 w-10 rounded border border-border bg-background flex items-center justify-center text-muted-foreground"
              >
                <Icon className="w-4 h-4" />
              </div>
            ))}
          </div>
        </div>

        <div className="mt-5 flex items-center justify-end">
          <button
            type="button"
            onClick={() => window.scrollTo({ top: 0, behavior: 'smooth' })}
            aria-label="Back to top"
            className="flex items-center gap-1.5 rounded-lg border border-border bg-background px-3 py-1.5 text-xs text-muted-foreground hover:text-foreground hover:border-foreground/30 transition-colors"
          >
            <ArrowUp className="w-3.5 h-3.5" />
            Back to top
          </button>
        </div>
      </div>
    </footer>
  );
}
