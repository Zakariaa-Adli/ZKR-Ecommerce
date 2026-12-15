import type { PrismaClient } from '@prisma/client';

/**
 * Connects with a short retry loop.
 *
 * Neon suspends an idle compute endpoint. The first connection after a suspend
 * can fail with P1001 while the endpoint wakes up. Retrying makes the database
 * tests reliable without hiding a real outage: the last error is rethrown.
 */
export async function connectWithRetry(
  prisma: PrismaClient,
  attempts = 6,
  delayMs = 2000
): Promise<void> {
  let lastError: unknown;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      await prisma.$connect();
      return;
    } catch (error) {
      lastError = error;
      if (attempt < attempts) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }

  throw lastError;
}
