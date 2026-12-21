/**
 * Best-effort client IP for rate limiting and audit records.
 *
 * Behind a proxy the trusted value is the first entry of x-forwarded-for.
 * Callers must treat a missing IP as a shared bucket, not as trusted identity.
 */

export type HeaderMap = Record<string, string | string[] | undefined>;

function readHeader(headers: HeaderMap, name: string): string | undefined {
  const value = headers[name] ?? headers[name.toLowerCase()];

  if (Array.isArray(value)) return value[0];
  if (typeof value === 'string') return value;

  return undefined;
}

export function getClientIp(headers: HeaderMap | null | undefined): string {
  if (!headers) return 'unknown';

  const forwarded = readHeader(headers, 'x-forwarded-for');
  const direct =
    readHeader(headers, 'x-real-ip') ??
    readHeader(headers, 'cf-connecting-ip') ??
    readHeader(headers, 'x-vercel-forwarded-for');

  const candidate = forwarded?.split(',')[0]?.trim() || direct?.trim();

  return candidate || 'unknown';
}

export function getClientIpFromHeaders(headers: { get(name: string): string | null }): string {
  const forwarded = headers.get('x-forwarded-for');
  const direct =
    headers.get('x-real-ip') ??
    headers.get('cf-connecting-ip') ??
    headers.get('x-vercel-forwarded-for');

  const candidate = forwarded?.split(',')[0]?.trim() || direct?.trim();

  return candidate || 'unknown';
}
