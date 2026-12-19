'use client';

import { useEffect, useRef } from 'react';
import { useRouter, usePathname } from 'next/navigation';
import { ZkrMark } from '@/components/brand/zkr-mark';
import { motion, AnimatePresence } from 'framer-motion';
import {
  X,
  Home,
  ShoppingBag,
  Tag,
  BookOpen,
  Info,
  Mail,
  User,
  LogOut,
  LogIn,
  UserPlus,
  Heart,
  Scale,
  Sun,
  Moon,
} from 'lucide-react';

import { Button } from '@/components/ui/button';
import { signOut, useSession } from 'next-auth/react';
import { useTheme } from 'next-themes';

const navLinks = [
  { href: '/', label: 'Home', icon: Home },
  { href: '/products', label: 'Products', icon: ShoppingBag },
  { href: '/categories', label: 'Categories', icon: Tag },
  { href: '/account/wishlist', label: 'Wishlist', icon: Heart },
  { href: '/compare', label: 'Compare', icon: Scale },
  { href: '/blog', label: 'Journal', icon: BookOpen },
  { href: '/about', label: 'About', icon: Info },
  { href: '/contact', label: 'Contact', icon: Mail },
];

type MobileMenuProps = {
  isOpen: boolean;
  onClose: () => void;
};

export function MobileMenu({ isOpen, onClose }: MobileMenuProps) {
  const router = useRouter();
  const pathname = usePathname();
  const { theme, setTheme } = useTheme();
  const { status } = useSession();
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLElement>(null);

  useEffect(() => {
    if (!isOpen) return;
    const previousOverflow = document.body.style.overflow;
    const previousFocus =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    document.body.style.overflow = 'hidden';
    closeButtonRef.current?.focus();

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
        return;
      }

      if (event.key === 'Tab') {
        const panel = panelRef.current;
        if (!panel) return;
        const focusable = Array.from(
          panel.querySelectorAll<HTMLElement>(
            'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
          )
        ).filter((element) => element.offsetParent !== null);
        if (focusable.length === 0) {
          event.preventDefault();
          return;
        }
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        const active = document.activeElement;
        if (event.shiftKey) {
          if (active === first || !panel.contains(active)) {
            event.preventDefault();
            last.focus();
          }
        } else if (active === last || !panel.contains(active)) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener('keydown', handleKeyDown);

    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      document.body.style.overflow = previousOverflow;
      if (previousFocus?.isConnected) previousFocus.focus();
    };
  }, [isOpen, onClose]);

  const navigate = (href: string) => {
    onClose();
    router.push(href);
  };

  return (
    <AnimatePresence>
      {isOpen && (
        <>
          {/* BACKDROP */}
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            aria-hidden="true"
            className="fixed inset-0 z-50 bg-black/50 backdrop-blur-sm"
            onClick={onClose}
          />

          {/* SIDEBAR */}
          <motion.aside
            ref={panelRef}
            id="mobile-navigation"
            role="dialog"
            aria-modal="true"
            aria-label="Site navigation"
            initial={{ x: '-100%' }}
            animate={{ x: 0 }}
            exit={{ x: '-100%' }}
            transition={{ type: 'spring', damping: 28, stiffness: 260 }}
            className="fixed left-0 top-0 bottom-0 z-50 w-80 max-w-[85vw] bg-background border-r border-border shadow-premium flex flex-col"
          >
            {/* HEADER */}
            <div className="flex items-center justify-between p-4 border-b border-border">
              <button
                type="button"
                onClick={() => navigate('/')}
                className="flex items-center gap-2.5 group"
              >
                <div className="relative h-9 w-9 rounded-lg bg-secondary border border-border flex items-center justify-center">
                  <ZkrMark size={22} />
                </div>

                <span className="font-semibold text-base tracking-tight text-foreground leading-none">
                  ZKR <span className="text-muted-foreground font-normal">Store</span>
                </span>
              </button>

              <Button
                ref={closeButtonRef}
                variant="ghost"
                size="icon"
                className="h-9 w-9"
                onClick={onClose}
                aria-label="Close menu"
              >
                <X className="w-5 h-5" />
              </Button>
            </div>

            {/* NAVIGATION */}
            <nav className="flex-1 p-4 space-y-1 overflow-y-auto">
              {navLinks.map((link) => {
                const isActive =
                  link.href === '/'
                    ? pathname === '/'
                    : pathname?.startsWith(link.href);

                return (
                  <button
                    key={link.href}
                    type="button"
                    onClick={() => navigate(link.href)}
                    className={`w-full flex items-center gap-3 px-3.5 py-2.5 rounded-lg transition-colors text-left text-sm font-medium ${
                      isActive
                        ? 'bg-secondary text-foreground border border-border'
                        : 'text-muted-foreground hover:text-foreground hover:bg-secondary/60 border border-transparent'
                    }`}
                  >
                    <link.icon
                      className={`w-4 h-4 shrink-0 ${
                        isActive ? 'text-primary' : ''
                      }`}
                    />
                    <span>{link.label}</span>
                  </button>
                );
              })}
            </nav>

            {/* FOOTER ACTIONS */}
            <div className="p-4 border-t border-border space-y-2">
              <Button
                variant="outline"
                className="w-full justify-start"
                onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
              >
                {theme === 'dark' ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
                {theme === 'dark' ? 'Light theme' : 'Dark theme'}
              </Button>

              {status === 'authenticated' ? (
                <>
                  <Button
                    variant="outline"
                    className="w-full justify-start"
                    onClick={() => navigate('/account')}
                  >
                    <User className="w-4 h-4" />
                    My account
                  </Button>

                  <Button
                    variant="ghost"
                    className="w-full justify-start text-destructive hover:text-destructive hover:bg-destructive/10"
                    onClick={() =>
                      signOut({
                        callbackUrl: '/',
                      })
                    }
                  >
                    <LogOut className="w-4 h-4" />
                    Sign out
                  </Button>
                </>
              ) : (
                <div className="grid grid-cols-2 gap-2 pt-1">
                  <Button
                    variant="outline"
                    className="w-full justify-center"
                    onClick={() => navigate('/login')}
                  >
                    <LogIn className="w-4 h-4" />
                    Sign in
                  </Button>
                  <Button
                    className="w-full justify-center"
                    onClick={() => navigate('/register')}
                  >
                    <UserPlus className="w-4 h-4" />
                    Sign up
                  </Button>
                </div>
              )}
            </div>
          </motion.aside>
        </>
      )}
    </AnimatePresence>
  );
}
