'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Bell, Search, Menu } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { ProfileDropdown } from '@/components/layout/profile-dropdown';
import { useAdminUIStore } from '@/stores/admin-ui.store';

export function AdminNavbar() {
  const toggleSidebar = useAdminUIStore((s) => s.toggleSidebar);
  const router = useRouter();
  const [query, setQuery] = useState('');

  const handleSearch = (e: React.FormEvent) => {
    e.preventDefault();
    const q = query.trim();
    if (!q) return;
    router.push(`/admin/products?q=${encodeURIComponent(q)}`);
  };

  return (
    <header className="sticky top-0 z-30 border-b border-border bg-background/80 backdrop-blur-xl">
      <div className="flex items-center justify-between h-16 px-4 md:px-6">
        <div className="flex items-center gap-4 flex-1">
          <Button variant="ghost" size="icon" className="lg:hidden" onClick={toggleSidebar} aria-label="Toggle menu">
            <Menu className="w-5 h-5" />
          </Button>
          <form onSubmit={handleSearch} className="relative max-w-md w-full hidden md:block">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
            <Input
              aria-label="Search products by name or SKU"
              placeholder="Search products by name or SKU..."
              className="pl-10"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </form>
        </div>

        <div className="flex items-center gap-2">
          <Button variant="ghost" size="icon" asChild aria-label="Notifications">
            <a href="/admin/notifications">
              <Bell className="w-5 h-5" />
            </a>
          </Button>
          <ProfileDropdown />
        </div>
      </div>
    </header>
  );
}
