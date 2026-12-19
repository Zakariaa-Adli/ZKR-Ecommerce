/** 
 * Server-side admin email allowlist. 
 * Contains only the two exact personal email addresses authorized as production 
 * SUPER_ADMIN accounts. Normalized at comparison time (trimmed, lowercased). 
 * Never exposed to client code. 
 */
export const ADMIN_ALLOWLIST = [
  'zr7791474@gmail.com',
  'zakariaaadlii@gmail.com',
] as const;

export type AdminAllowlistEntry = (typeof ADMIN_ALLOWLIST)[number];

/** 
 * Normalize and check if an email belongs to the allowlist. 
 * Returns true only for the two exact authorized emails. 
 */
export function isAllowlistedAdmin(email: string): boolean {
  const normalized = email.trim().toLowerCase();
  return ADMIN_ALLOWLIST.includes(normalized as AdminAllowlistEntry);
}