'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { ZkrMark } from '@/components/brand/zkr-mark';
import { useState, useEffect, useCallback, useRef } from 'react';
import { Search, ShoppingCart, Menu, Heart, Sun, Moon, Scale } from 'lucide-react';
import { useTheme } from 'next-themes';
import { useSession } from 'next-auth/react';

import { Button } from '@/components/ui/button';

import { useCartItemsCount } from '@/stores/cart.store';
import { useWishlistCount } from '@/stores/wishlist.store';
import { useCompareCount } from '@/stores/compare.store';

import { ProfileDropdown } from './profile-dropdown';
import { CommandPalette } from './command-palette';
import { MobileMenu } from './mobile-menu';

const navLinks = [
  { href: '/', label: 'Home' },
  { href: '/products', label: 'Products' },
  { href: '/categories', label: 'Categories' },
  { href: '/blog', label: 'Journal' },
  { href: '/about', label: 'About' },
  { href: '/contact', label: 'Contact' },
];

export function Navbar() {
  const pathname = usePathname();
  const { theme, setTheme } = useTheme();
  const { status } = useSession();

  const [mounted, setMounted] = useState(false);
  const [isScrolled, setIsScrolled] = useState(false);
  const [isMobileMenuOpen, setIsMobileMenuOpen] = useState(false);
  const [isCommandOpen, setIsCommandOpen] = useState(false);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const openCommandPalette = useCallback((trigger: HTMLElement | null) => {
    returnFocusRef.current = trigger;
    setIsCommandOpen(true);
  }, []);
  const closeMobileMenu = useCallback(() => setIsMobileMenuOpen(false), []);
  const closeCommandPalette = useCallback(() => setIsCommandOpen(false), []);

  const cartItemsCount = useCartItemsCount();
  const wishlistCount = useWishlistCount();
  const compareCount = useCompareCount();

  useEffect(() => {
    setMounted(true);
  }, []);

  useEffect(() => {
    const handleScroll = () => setIsScrolled(window.scrollY > 12);
    handleScroll();
    window.addEventListener('scroll', handleScroll, { passive: true });
    return () => window.removeEventListener('scroll', handleScroll);
  }, []);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'k') {
        e.preventDefault();
        openCommandPalette(
          document.activeElement instanceof HTMLElement
            ? document.activeElement
            : null
        );
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [openCommandPalette]);

  return (
    <>
      <header
        className={`fixed top-0 left-0 right-0 z-50 transition-colors duration-200 ${
          isScrolled
            ? 'surface-nav shadow-sm'
            : 'bg-background/80 backdrop-blur-md border-b border-border/60'
        }`}
      >
        <div className="container mx-auto px-4">
          <div className="flex items-center justify-between h-[68px] gap-4">
            {/* Logo */}
            <Link href="/" className="flex items-center gap-2.5 shrink-0 group">
              <div className="relative h-9 w-9 rounded-lg bg-secondary border border-border flex items-center justify-center transition-colors group-hover:border-foreground/30">
                <ZkrMark size={22} priority />
              </div>
              <span className="font-semibold text-base hidden sm:block tracking-tight text-foreground">
                ZKR <span className="text-muted-foreground font-normal">Store</span>
              </span>
            </Link>

            {/* Nav links */}
            <nav aria-label="Main navigation" className="hidden lg:flex items-center gap-1">
              {navLinks.map((link) => {
                const isActive =
                  link.href === '/'
                    ? pathname === '/'
                    : pathname?.startsWith(link.href);

                return (
                  <Link
                    key={link.href}
                    href={link.href}
                    className={`relative px-3.5 py-2 rounded-lg text-sm font-medium transition-colors ${
                      isActive
                        ? 'text-foreground bg-secondary'
                        : 'text-muted-foreground hover:text-foreground hover:bg-secondary/60'
                    }`}
                  >
                    {link.label}
                  </Link>
                );
              })}
            </nav>

            {/* Actions */}
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                data-search-trigger="desktop"
                aria-keyshortcuts="Control+K Meta+K"
                onClick={(e) => openCommandPalette(e.currentTarget)}
                className="hidden sm:flex items-center gap-2 h-9 px-3 rounded-lg border border-border bg-secondary/50 text-muted-foreground hover:text-foreground hover:bg-secondary transition-colors"
              >
                <Search className="w-4 h-4" />
                <span className="text-xs">Search</span>
                <kbd className="ml-1 hidden md:inline text-[10px] font-mono font-medium px-1.5 py-0.5 rounded bg-background border border-border text-muted-foreground">
                  ⌘K
                </kbd>
              </button>

              <Button
                variant="ghost"
                size="icon"
                className="sm:hidden h-9 w-9"
                data-search-trigger="mobile"
                onClick={(e) => openCommandPalette(e.currentTarget)}
                aria-label="Search catalog"
              >
                <Search className="w-[18px] h-[18px]" />
              </Button>

              {mounted && (
                <Button
                  variant="ghost"
                  size="icon"
                  className="hidden sm:inline-flex h-9 w-9"
                  onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
                  aria-label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
                >
                  {theme === 'dark' ? (
                    <Sun className="w-[18px] h-[18px]" />
                  ) : (
                    <Moon className="w-[18px] h-[18px]" />
                  )}
                </Button>
              )}

              <Button
                variant="ghost"
                size="icon"
                className="relative hidden sm:inline-flex h-9 w-9"
                asChild
              >
                <Link
                  href="/account/wishlist"
                  aria-label={
                    wishlistCount > 0
                      ? `Wishlist, ${wishlistCount} ${wishlistCount === 1 ? 'item' : 'items'}`
                      : 'Wishlist'
                  }
                >
                  <Heart className="w-[18px] h-[18px]" />
                  {wishlistCount > 0 && (
                    <span className="absolute -top-0.5 -right-0.5 flex items-center justify-center h-4 min-w-[16px] px-1 rounded-full bg-primary text-[10px] font-semibold text-primary-foreground tabular-price">
                      {wishlistCount}
                    </span>
                  )}
                </Link>
              </Button>

              <Button
                variant="ghost"
                size="icon"
                className="relative hidden sm:inline-flex h-9 w-9"
                asChild
              >
                <Link
                  href="/compare"
                  aria-label={
                    compareCount > 0
                      ? `Compare products, ${compareCount} ${compareCount === 1 ? 'item' : 'items'}`
                      : 'Compare products'
                  }
                >
                  <Scale className="w-[18px] h-[18px]" />
                  {compareCount > 0 && (
                    <span className="absolute -top-0.5 -right-0.5 flex items-center justify-center h-4 min-w-[16px] px-1 rounded-full bg-primary text-[10px] font-semibold text-primary-foreground tabular-price">
                      {compareCount}
                    </span>
                  )}
                </Link>
              </Button>

              <Button
                variant="ghost"
                size="icon"
                className="relative h-9 w-9"
                asChild
              >
                <Link
                  href="/cart"
                  aria-label={
                    cartItemsCount > 0
                      ? `Shopping cart, ${cartItemsCount} ${cartItemsCount === 1 ? 'item' : 'items'}`
                      : 'Shopping cart'
                  }
                >
                  <ShoppingCart className="w-[18px] h-[18px]" />
                  {cartItemsCount > 0 && (
                    <span className="absolute -top-0.5 -right-0.5 flex items-center justify-center h-4 min-w-[16px] px-1 rounded-full bg-primary text-[10px] font-semibold text-primary-foreground tabular-price">
                      {cartItemsCount}
                    </span>
                  )}
                </Link>
              </Button>

              <div className="w-px h-5 bg-border mx-1 hidden sm:block" />

              {status !== 'authenticated' && (
                <div className="hidden sm:flex items-center gap-2 shrink-0">
                  <Link
                    href="/login"
                    className="whitespace-nowrap px-2.5 py-1.5 text-sm font-medium text-muted-foreground hover:text-foreground transition-colors"
                  >
                    Sign in
                  </Link>
                  <Button size="sm" asChild>
                    <Link href="/register">Create account</Link>
                  </Button>
                </div>
              )}

              <div className="hidden sm:block">
                <ProfileDropdown />
              </div>

              <Button
                variant="ghost"
                size="icon"
                className="lg:hidden h-9 w-9"
                onClick={() => setIsMobileMenuOpen(true)}
                aria-label="Open menu"
                aria-expanded={isMobileMenuOpen}
                aria-controls="mobile-navigation"
              >
                <Menu className="w-[18px] h-[18px]" />
              </Button>
            </div>
          </div>
        </div>
      </header>

      <MobileMenu isOpen={isMobileMenuOpen} onClose={closeMobileMenu} />

      <CommandPalette
        isOpen={isCommandOpen}
        onClose={closeCommandPalette}
        returnFocusRef={returnFocusRef}
      />
    </>
  );
}
