import { timingSafeEqual } from 'node:crypto';

/**
 * Constant-time comparison for operational endpoint secrets. Missing or
 * differently sized values fail closed without timing leakage.
 */
export function verifyOperationalSecret(
  provided: string | null | undefined,
  expected: string | null | undefined
): boolean {
  if (!provided || !expected) return false;
  const providedBuffer = Buffer.from(provided, 'utf8');
  const expectedBuffer = Buffer.from(expected, 'utf8');
  if (providedBuffer.length !== expectedBuffer.length) return false;
  return timingSafeEqual(providedBuffer, expectedBuffer);
}

export function extractBearerOrHeaderSecret(
  headers: Headers,
  headerName: string
): string | null {
  const direct = headers.get(headerName);
  if (direct) return direct;
  const authorization = headers.get('authorization');
  if (authorization?.toLowerCase().startsWith('bearer ')) {
    return authorization.slice(7).trim() || null;
  }
  return null;
}
