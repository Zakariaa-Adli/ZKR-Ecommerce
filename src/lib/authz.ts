import { auth } from './auth';
import prisma from './prisma';
import { ForbiddenError, UnauthorizedError } from './auth-errors';
import {
  canAccessAdmin,
  hasPermission,
  type Permission,
} from './permissions';

export type AuthenticatedUser = {
  id: string;
  email: string;
  role: string;
  status: string;
  deletedAt: Date | null;
  emailVerified: Date | null;
};

/**
 * Reads the current user from the database instead of trusting the JWT alone.
 * A missing, deleted or suspended account is treated as signed out.
 */
export async function getAuthenticatedUser(): Promise<AuthenticatedUser | null> {
  const session = await auth();
  const userId = session?.user?.id;

  if (!userId) return null;

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      email: true,
      role: true,
      status: true,
      deletedAt: true,
      emailVerified: true,
    },
  });

  if (!user || user.deletedAt || user.status !== 'active') {
    return null;
  }

  return user;
}

export async function requireUser(): Promise<AuthenticatedUser> {
  const user = await getAuthenticatedUser();

  if (!user) {
    throw new UnauthorizedError('You must be signed in to continue.');
  }

  return user;
}

/**
 * Authoritative permission check for server actions. Always reads the role
 * from the database so a role change takes effect immediately.
 */
export async function requirePermission(
  permission: Permission
): Promise<AuthenticatedUser> {
  const user = await requireUser();

  if (!hasPermission(user.role, permission)) {
    throw new ForbiddenError(
      'You do not have permission to perform this action.'
    );
  }

  return user;
}

export async function requireAdminAccess(): Promise<AuthenticatedUser> {
  const user = await requireUser();

  if (!canAccessAdmin(user.role)) {
    throw new ForbiddenError('You do not have access to the admin area.');
  }

  return user;
}
