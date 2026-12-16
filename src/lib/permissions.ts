/**
 * Role and permission policy.
 *
 * This file is intentionally free of server-only imports so the same rules can
 * be used by middleware, server actions and client navigation.
 */

export const ROLES = [
  'CUSTOMER',
  'EMPLOYEE',
  'MANAGER',
  'ADMIN',
  'SUPER_ADMIN',
] as const;

export type Role = (typeof ROLES)[number];

export type Permission =
  | 'admin:access'
  | 'analytics:read'
  | 'catalog:read'
  | 'catalog:write'
  | 'orders:read'
  | 'orders:write'
  | 'refunds:write'
  | 'customers:read'
  | 'users:manage'
  | 'roles:manage';

/**
 * Permission matrix. Keep the roles distinct:
 * - EMPLOYEE: read-only catalog and order access, no revenue analytics.
 * - MANAGER: catalog and order management, customer read and analytics.
 * - ADMIN: manager permissions plus user management.
 * - SUPER_ADMIN: everything, including future role management.
 */
const ROLE_PERMISSIONS: Record<Role, readonly Permission[]> = {
  CUSTOMER: [],
  EMPLOYEE: ['admin:access', 'catalog:read', 'orders:read'],
  MANAGER: [
    'admin:access',
    'analytics:read',
    'catalog:read',
    'catalog:write',
    'orders:read',
    'orders:write',
    'refunds:write',
    'customers:read',
  ],
  ADMIN: [
    'admin:access',
    'analytics:read',
    'catalog:read',
    'catalog:write',
    'orders:read',
    'orders:write',
    'refunds:write',
    'customers:read',
    'users:manage',
  ],
  SUPER_ADMIN: [
    'admin:access',
    'analytics:read',
    'catalog:read',
    'catalog:write',
    'orders:read',
    'orders:write',
    'refunds:write',
    'customers:read',
    'users:manage',
    'roles:manage',
  ],
};

export function normalizeRole(role: string | null | undefined): Role {
  return ROLES.includes(role as Role) ? (role as Role) : 'CUSTOMER';
}

export function hasPermission(
  role: string | null | undefined,
  permission: Permission
): boolean {
  return ROLE_PERMISSIONS[normalizeRole(role)].includes(permission);
}

export function canAccessAdmin(role: string | null | undefined): boolean {
  return hasPermission(role, 'admin:access');
}
