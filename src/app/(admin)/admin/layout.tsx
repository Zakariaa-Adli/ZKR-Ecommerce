import { redirect } from 'next/navigation';
import { getAuthenticatedUser } from '@/lib/authz';
import { canAccessAdmin } from '@/lib/permissions';
import { AdminSidebar } from '@/components/admin/sidebar';
import { AdminNavbar } from '@/components/admin/navbar';

export default async function AdminLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  // Defense in depth: middleware already gates /admin, but every admin
  // page/layout re-checks here too, using the current database record rather
  // than the role stored in the JWT.
  const user = await getAuthenticatedUser();

  if (!user) {
    redirect('/login?redirect=/admin');
  }

  if (!canAccessAdmin(user.role)) {
    redirect('/account');
  }

  return (
    <div className="min-h-screen bg-background">
      <a
        href="#admin-main"
        className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-[100] focus:rounded-lg focus:bg-primary focus:px-4 focus:py-2 focus:text-sm focus:font-medium focus:text-primary-foreground focus:outline-none focus:ring-2 focus:ring-ring"
      >
        Skip to admin content
      </a>
      <AdminSidebar role={user.role} />
      <div className="lg:pl-64">
        <AdminNavbar />
        <main id="admin-main" className="p-4 md:p-6 lg:p-8">
          {children}
        </main>
      </div>
    </div>
  );
}
