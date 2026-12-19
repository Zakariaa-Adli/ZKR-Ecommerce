import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { getToken } from 'next-auth/jwt';
import { canAccessAdmin } from '@/lib/permissions';

const publicPaths = [
  '/',
  '/login',
  '/register',
  '/forgot-password',
  '/reset-password',
  '/verify-email',
  '/products',
  '/categories',
  '/compare',
  '/about',
  '/contact',
  '/blog',
  '/faq',
  '/privacy',
  '/terms',
  '/cookies',
  '/shipping',
  '/returns',
  '/refund',
  '/track-order',
  '/help',
  '/careers',
];

const adminPaths = ['/admin'];
const customerPaths = ['/account', '/checkout', '/orders'];

function matchesPublicPath(pathname: string) {
  return publicPaths.some((path) => {
    // '/' must only match the homepage itself — matching it as a prefix
    // would make every route "public" since all pathnames start with '/'.
    if (path === '/') return pathname === '/';
    return pathname === path || pathname.startsWith(`${path}/`);
  });
}

function authSecret() {
  return process.env.AUTH_SECRET || process.env.NEXTAUTH_SECRET;
}

async function readSessionToken(request: NextRequest) {
  const secret = authSecret();

  // Without a secret NextAuth cannot verify a session. Let pages render so
  // the misconfiguration is visible instead of throwing in middleware.
  if (!secret) return null;

  try {
    return await getToken({ req: request, secret });
  } catch {
    // A malformed token/header must behave like a signed-out request, not a
    // 500 response.
    return null;
  }
}

export async function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;

  // Auth pages are public, but a signed-in user should not see them.
  if (pathname === '/login' || pathname === '/register') {
    const token = await readSessionToken(request);

    if (token && !token.invalid) {
      const redirectPath = canAccessAdmin(token.role) ? '/admin' : '/account';
      return NextResponse.redirect(new URL(redirectPath, request.url));
    }

    return NextResponse.next();
  }

  if (matchesPublicPath(pathname)) {
    return NextResponse.next();
  }

  const token = await readSessionToken(request);
  const authenticated = token && !token.invalid ? token : null;

  // Admin protection
  if (adminPaths.some((path) => pathname.startsWith(path))) {
    if (!authenticated) {
      return NextResponse.redirect(
        new URL('/login?redirect=/admin', request.url)
      );
    }

    if (!canAccessAdmin(authenticated.role)) {
      return NextResponse.redirect(new URL('/account', request.url));
    }
  }

  // Customer protection
  if (customerPaths.some((path) => pathname.startsWith(path))) {
    if (!authenticated) {
      return NextResponse.redirect(
        new URL(`/login?redirect=${pathname}`, request.url)
      );
    }
  }

  return NextResponse.next();
}

export const config = {
  matcher: [
    '/((?!_next/static|_next/image|favicon.ico|api/auth|manifest.json|sw.js).*)',
  ],
};
