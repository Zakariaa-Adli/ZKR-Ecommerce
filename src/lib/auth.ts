import NextAuth, { type NextAuthOptions } from 'next-auth';
import { PrismaAdapter } from '@auth/prisma-adapter';
import Credentials from 'next-auth/providers/credentials';
import Google from 'next-auth/providers/google';
import GitHub from 'next-auth/providers/github';
import bcrypt from 'bcryptjs';
import prisma from './prisma';
import { loginSchema } from './validations';
import {
  getLoginRejectionReason,
  getSessionIdentity,
  isSessionRevokedByPasswordChange,
  normalizeEmail,
} from './auth-policy';
import { normalizeRole } from './permissions';
import { checkAuthRateLimit, AUTH_RATE_LIMITS } from './auth-rate-limit';
import { getClientIp, type HeaderMap } from './request-ip';
import { isAllowlistedAdmin } from './admin-allowlist';

// used by auth.service.ts
export async function hashPassword(password: string) {
  return bcrypt.hash(password, 12);
}

// optional helper
export async function verifyPassword(
  password: string,
  hashedPassword: string
) {
  return bcrypt.compare(password, hashedPassword);
}

// How often the JWT is refreshed from the database. Admin actions always
// re-read the database, so this only affects navigation and UI state.
const ROLE_REFRESH_MS = 60_000;

export const authOptions: NextAuthOptions = {
  // NextAuth v4 auto-reads NEXTAUTH_SECRET by default, but this project's
  // .env uses AUTH_SECRET (the v5 convention) — without this explicit
  // wiring, NextAuth would silently fail to pick up the configured secret.
  secret: process.env.AUTH_SECRET || process.env.NEXTAUTH_SECRET,

  adapter: PrismaAdapter(prisma) as any,

  session: {
    strategy: 'jwt',
    maxAge: 30 * 24 * 60 * 60,
  },

  pages: {
    signIn: '/login',
    signOut: '/logout',
    error: '/auth/error',
    verifyRequest: '/verify-email',
  },

  providers: [
    Credentials({
      credentials: {
        email: {
          label: 'Email',
          type: 'email',
        },
        password: {
          label: 'Password',
          type: 'password',
        },
      },

      async authorize(credentials, req) {
        const parsed = loginSchema.safeParse(credentials);

        if (!parsed.success) {
          return null;
        }

        const email = normalizeEmail(parsed.data.email);
        const { password } = parsed.data;

        // Throttle credential guessing per IP and per account. A rejected
        // request returns the same generic failure as a wrong password.
        const ip = getClientIp(req?.headers as HeaderMap | undefined);
        const [ipLimit, emailLimit] = await Promise.all([
          checkAuthRateLimit(`login:ip:${ip}`, AUTH_RATE_LIMITS.loginIp),
          checkAuthRateLimit(`login:email:${email}`, AUTH_RATE_LIMITS.loginEmail),
        ]);

        if (!ipLimit.success || !emailLimit.success) {
          return null;
        }

        const user = await prisma.user.findUnique({
          where: { email },
        });

        if (!user || !user.password) {
          return null;
        }

        // Always compare the password first so an unverified or suspended
        // account cannot be distinguished from a wrong password by timing.
        const valid = await bcrypt.compare(password, user.password);

        if (!valid) {
          return null;
        }

        // Email verification, account status and soft deletion are enforced
        // here, on the server, for every credentials login.
        if (getLoginRejectionReason(user)) {
          return null;
        }

        // Best effort only — a logging failure must not block a valid login.
        await prisma.user
          .update({
            where: { id: user.id },
            data: { lastLoginAt: new Date() },
          })
          .catch(() => {});

        return {
          id: user.id,
          email: user.email,
          name: user.name,
          role: normalizeRole(user.role),
          twoFactorEnabled: user.twoFactorEnabled ?? false,
        };
      },
    }),

    ...(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET
      ? [
          Google({
            clientId: process.env.GOOGLE_CLIENT_ID,
            clientSecret: process.env.GOOGLE_CLIENT_SECRET,
          }),
        ]
      : []),

    ...(process.env.GITHUB_CLIENT_ID && process.env.GITHUB_CLIENT_SECRET
      ? [
          GitHub({
            clientId: process.env.GITHUB_CLIENT_ID,
            clientSecret: process.env.GITHUB_CLIENT_SECRET,
          }),
        ]
      : []),
  ],

  callbacks: {
    async jwt({ token, user }) {
      if (user) {
        token.id = (user as any).id;
        token.email = (user as any).email;
        token.role = normalizeRole((user as any).role);
        token.twoFactorEnabled = (user as any).twoFactorEnabled ?? false;
        token.roleCheckedAt = 0;
        // NextAuth re-encodes the JWT on every session read and `iat` is
        // rewritten each time. Keep the original sign-in time in a separate
        // claim so a password change can still revoke this session.
        token.sessionIssuedAt = Math.floor(Date.now() / 1000);
      }

      const now = Date.now();
      const lastChecked =
        typeof token.roleCheckedAt === 'number' ? token.roleCheckedAt : 0;

      // Refresh the role and account state from the database. This makes a
      // role change, suspension or deletion effective without waiting for
      // the 30-day JWT to expire.
      if (token.id && (user || now - lastChecked > ROLE_REFRESH_MS)) {
        const dbUser = await prisma.user.findUnique({
          where: { id: token.id as string },
          select: {
            role: true,
            status: true,
            deletedAt: true,
            passwordChangedAt: true,
            email: true,
            emailVerified: true,
          },
        });

        // Server-side allowlist: only the two exact verified emails can become
        // SUPER_ADMIN. This is idempotent and never downgrades an existing
        // SUPER_ADMIN to a lower role. Unverified accounts are never promoted.
        const allowlistedAndVerified =
          !!dbUser &&
          isAllowlistedAdmin(dbUser.email ?? '') &&
          !!dbUser.emailVerified;

        if (allowlistedAndVerified) {
          await prisma.user.update({
            where: { id: token.id as string },
            data: { role: 'SUPER_ADMIN' },
          }).catch(() => {});
        }

        const identity = getSessionIdentity(dbUser);

        // For allowlisted verified users, force SUPER_ADMIN. For everyone else,
        // use the role from the database (which may have been downgraded for
        // demo accounts or promoted via the admin script).
        if (allowlistedAndVerified) {
          token.role = 'SUPER_ADMIN';
        } else {
          token.role = identity.role;
        }

        const issuedAt =
          typeof token.sessionIssuedAt === 'number'
            ? token.sessionIssuedAt
            : typeof token.iat === 'number'
              ? token.iat
              : null;

        token.invalid =
          identity.invalid ||
          isSessionRevokedByPasswordChange(
            issuedAt,
            dbUser?.passwordChangedAt
          );
        token.roleCheckedAt = now;
      }

      return token;
    },

    async session({ session, token }) {
      // A deleted or suspended account keeps a valid JWT until it expires.
      // Returning no user makes every server check treat it as signed out.
      if (token.invalid) {
        return { expires: session.expires, user: undefined } as any;
      }

      if (session.user) {
        (session.user as any).id = token.id;
        (session.user as any).role = token.role;
        (session.user as any).twoFactorEnabled = token.twoFactorEnabled;
      }

      return session;
    },
  },
};

// NextAuth handler
export const { handlers, signIn, signOut } = NextAuth(authOptions);

// compatible with your services using auth()
export async function auth() {
  const { getServerSession } = await import('next-auth');

  return getServerSession(authOptions);
}
