/**
 * Validates and normalizes the shipping address submitted at checkout.
 * Shared by the Stripe checkout route and the demo checkout route so both
 * enforce the exact same field limits and email format.
 */
export function normalizeShippingAddress(
  raw: unknown
): Record<string, string> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const input = raw as Record<string, unknown>;

  const required = (key: 'address' | 'city' | 'postalCode', max: number) => {
    const value = input[key];
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > max) return null;
    return trimmed;
  };
  const optional = (key: string, max: number, pattern?: RegExp) => {
    const value = input[key];
    if (value === undefined || value === null) return '';
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    if (trimmed.length > max) return null;
    if (trimmed && pattern && !pattern.test(trimmed)) return null;
    return trimmed;
  };

  const address = required('address', 300);
  const city = required('city', 120);
  const postalCode = required('postalCode', 32);
  const fullName = optional('fullName', 150);
  const email = optional('email', 254);
  const phone = optional('phone', 40);
  if (
    address === null ||
    city === null ||
    postalCode === null ||
    fullName === null ||
    email === null ||
    phone === null
  ) {
    return null;
  }
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;

  return {
    ...(fullName ? { fullName } : {}),
    ...(email ? { email } : {}),
    ...(phone ? { phone } : {}),
    address,
    city,
    postalCode,
  };
}
