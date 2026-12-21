'use client';

import { useEffect } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import {
  LayoutDashboard,
  Package,
  ShoppingCart,
  Users,
  Layers,
  Database,
  X,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { cn } from '@/lib/utils';
import { ZkrMark } from '@/components/brand/zkr-mark';
import { hasPermission, type Permission } from '@/lib/permissions';
import { useAdminUIStore } from '@/stores/admin-ui.store';

type MenuItem = {
  href: string;
  label: string;
  icon: LucideIcon;
  permission: Permission;
};

const menuItems: Array<{ title: string; items: MenuItem[] }> = [
  {
    title: 'Overview',
    items: [
      { href: '/admin', label: 'Dashboard', icon: LayoutDashboard, permission: 'analytics:read' },
    ],
  },
  {
    title: 'Catalog',
    items: [
      { href: '/admin/products', label: 'Products', icon: Package, permission: 'catalog:read' },
      { href: '/admin/categories', label: 'Categories', icon: Layers, permission: 'catalog:read' },
      { href: '/admin/inventory', label: 'Inventory', icon: Database, permission: 'catalog:read' },
    ],
  },
  {
    title: 'Sales',
    items: [
      { href: '/admin/orders', label: 'Orders', icon: ShoppingCart, permission: 'orders:read' },
      { href: '/admin/customers', label: 'Customers', icon: Users, permission: 'customers:read' },
    ],
  },
];

export function AdminSidebar({ role }: { role: string }) {
  const pathname = usePathname();
  const sidebarOpen = useAdminUIStore((s) => s.sidebarOpen);
  const closeSidebar = useAdminUIStore((s) => s.closeSidebar);

  const visibleSections = menuItems
    .map((section) => ({
      ...section,
      items: section.items.filter((item) =>
        hasPermission(role, item.permission)
      ),
    }))
    .filter((section) => section.items.length > 0);

  useEffect(() => {
    if (!sidebarOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeSidebar();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [sidebarOpen, closeSidebar]);

  return (
    <>
      {/* Mobile backdrop */}
      {sidebarOpen && (
        <div
          className="fixed inset-0 z-30 bg-black/50 lg:hidden"
          onClick={closeSidebar}
          aria-hidden="true"
        />
      )}

      <aside
        role="navigation"
        aria-label="Admin navigation"
        className={cn(
          'fixed left-0 top-0 bottom-0 z-40 w-64 bg-background border-r border-border transition-transform duration-200 lg:translate-x-0 lg:block',
          sidebarOpen ? 'translate-x-0' : '-translate-x-full lg:translate-x-0'
        )}
      >
        <div className="flex flex-col h-full">
          {/* Logo */}
          <div className="p-4 border-b border-border flex items-center justify-between">
            <Link href="/admin" className="flex items-center space-x-2" onClick={closeSidebar}>
              <div className="relative h-9 w-9 rounded-lg bg-secondary border border-border flex items-center justify-center">
                <ZkrMark size={22} priority />
              </div>
              <div>
                <p className="font-bold">ZKR Admin</p>
                <p className="text-xs text-muted-foreground">Management Panel</p>
              </div>
            </Link>
            <button
              onClick={closeSidebar}
              className="lg:hidden text-muted-foreground hover:text-foreground"
              aria-label="Close menu"
            >
              <X className="w-5 h-5" />
            </button>
          </div>

          {/* Navigation */}
          <nav className="flex-1 overflow-y-auto p-3 space-y-6">
            {visibleSections.map((section) => (
              <div key={section.title}>
                <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wider px-3 mb-2">
                  {section.title}
                </p>
                <div className="space-y-1">
                  {section.items.map((item) => {
                    const isActive =
                      item.href === '/admin'
                        ? pathname === '/admin'
                        : pathname === item.href || pathname.startsWith(item.href + '/');
                    return (
                      <Link
                        key={item.href}
                        href={item.href}
                        onClick={closeSidebar}
                        className={cn(
                          'flex items-center gap-3 px-3 py-2 rounded-lg text-sm transition-colors',
                          isActive
                            ? 'bg-primary/10 text-primary font-medium'
                            : 'text-foreground/70 hover:bg-muted hover:text-foreground'
                        )}
                      >
                        <item.icon className="w-4 h-4" />
                        <span>{item.label}</span>
                      </Link>
                    );
                  })}
                </div>
              </div>
            ))}
          </nav>

          {/* Footer */}
          <div className="p-3 border-t border-border">
            <Link
              href="/"
              className="flex items-center gap-3 px-3 py-2 rounded-lg text-sm text-foreground/70 hover:bg-muted hover:text-foreground transition-colors"
            >
              <LayoutDashboard className="w-4 h-4" />
              <span>View Store</span>
            </Link>
          </div>
        </div>
      </aside>
    </>
  );
}
