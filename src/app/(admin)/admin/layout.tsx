import { redirect } from 'next/navigation';
import { auth } from '@/lib/auth';
import { AdminSidebar } from '@/components/admin/sidebar';
import { AdminNavbar } from '@/components/admin/navbar';

const ADMIN_ROLES = ['ADMIN', 'SUPER_ADMIN', 'MANAGER'];

export default async function AdminLayout({ children }: { children: React.ReactNode }) {
  // Defense in depth: middleware already gates /admin, but every admin
  // page/layout re-checks here too, so admin access never depends on a
  // single layer of protection.
  const session = await auth();

  if (!session?.user) {
    redirect('/login?redirect=/admin');
  }

  if (!ADMIN_ROLES.includes((session.user as any).role)) {
    redirect('/account');
  }

  return (
    <div className="min-h-screen bg-background">
      <AdminSidebar />
      <div className="lg:pl-64">
        <AdminNavbar />
        <main className="p-4 md:p-6 lg:p-8">{children}</main>
      </div>
    </div>
  );
}