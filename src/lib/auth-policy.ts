import { normalizeRole, type Role } from './permissions';

/**
 * Pure authentication policy helpers.
 *
 * Keeping these rules out of the NextAuth configuration makes them testable
 * without a database or a running Next.js server.
 */

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export type LoginCandidate = {
  password?: string | null;
  emailVerified?: Date | null;
  status?: string | null;
  deletedAt?: Date | null;
};

export type LoginRejection =
  | 'not_found'
  | 'no_password'
  | 'unverified'
  | 'suspended'
  | 'deleted'
  | null;

/**
 * Returns the reason a credentials login must be rejected, or null when the
 * account may sign in. Callers must still verify the password.
 */
export function getLoginRejectionReason(
  user: LoginCandidate | null
): LoginRejection {
  if (!user) return 'not_found';
  if (!user.password) return 'no_password';
  if (user.deletedAt) return 'deleted';
  if (user.status && user.status !== 'active') return 'suspended';
  if (!user.emailVerified) return 'unverified';
  return null;
}

/**
 * A JWT issued before the last password change must be treated as signed out.
 * `issuedAtSeconds` is the standard JWT `iat` claim.
 */
export function isSessionRevokedByPasswordChange(
  issuedAtSeconds: number | null | undefined,
  passwordChangedAt: Date | null | undefined
): boolean {
  if (!passwordChangedAt || typeof issuedAtSeconds !== 'number') return false;

  // Allow one second of clock tolerance between signing and the write.
  return passwordChangedAt.getTime() > issuedAtSeconds * 1000 + 1000;
}

export type SessionIdentity = {
  role: Role;
  invalid: boolean;
};

/**
 * Resolves the authoritative role for a session from the current database
 * record. Missing, deleted or suspended users produce an invalid identity so
 * the session can be cleared instead of keeping stale access.
 */
export function getSessionIdentity(
  user: {
    role?: string | null;
    status?: string | null;
    deletedAt?: Date | null;
  } | null
): SessionIdentity {
  if (!user || user.deletedAt || (user.status ?? 'active') !== 'active') {
    return { role: 'CUSTOMER', invalid: true };
  }

  return { role: normalizeRole(user.role), invalid: false };
}
