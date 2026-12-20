import { redirect } from 'next/navigation';
import { auth } from '@/lib/auth';

export default async function AccountLayout({ children }: { children: React.ReactNode }) {
  // Defense in depth: middleware already gates /account, but this re-checks
  // here too, so a signed-out visitor gets a clean redirect to login instead
  // of the pages below throwing an unhandled UnauthorizedError.
  const session = await auth();

  if (!session?.user) {
    redirect('/login?redirect=/account');
  }

  return <div className="overflow-x-hidden">{children}</div>;
}
