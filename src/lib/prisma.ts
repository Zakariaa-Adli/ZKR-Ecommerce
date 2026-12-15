import { PrismaClient } from '@prisma/client';

/**
 * One client per process. Next.js hot reload would otherwise open a new
 * connection pool on every change. In production the module is evaluated
 * once per server instance.
 *
 * Neon suspends an idle compute endpoint. The first query after a suspend can
 * fail before it reaches the server (`P1001` unreachable, `P1002` connect
 * timeout, `P2024` pool timeout). A short bounded retry hides that cold start
 * from the visitor and from static generation without hiding a real outage:
 * the last error is always rethrown.
 *
 * Only pre-execution errors are retried. Errors that can arrive after the
 * server already ran the statement (`P1017` closed connection, lost socket)
 * are not retried, so a write such as an order or a stock change can never be
 * applied twice.
 */

const TRANSIENT_CODES = new Set(['P1001', 'P1002', 'P2024']);
const MAX_RETRIES = 3;
const RETRY_DELAY_MS = 1000;

function isTransientDatabaseError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;

  const code = (error as { errorCode?: string }).errorCode;
  if (code && TRANSIENT_CODES.has(code)) return true;

  const message = (error as { message?: string }).message ?? '';
  return (
    message.includes("Can't reach database server") ||
    message.includes('Connection pool timed out')
  );
}

function retryDelay(attempt: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, RETRY_DELAY_MS * attempt);
  });
}

function createClient() {
  const base = new PrismaClient({
    log: process.env.NODE_ENV === 'development' ? ['error', 'warn'] : ['error'],
    datasources: {
      db: {
        url: process.env.DATABASE_URL,
      },
    },
  });

  return base.$extends({
    name: 'transient-connection-retry',
    query: {
      async $allOperations({ args, query }) {
        let attempt = 0;

        for (;;) {
          try {
            return await query(args);
          } catch (error) {
            attempt += 1;

            if (attempt > MAX_RETRIES || !isTransientDatabaseError(error)) {
              throw error;
            }

            await retryDelay(attempt);
          }
        }
      },
    },
  });
}

type Client = ReturnType<typeof createClient>;

const globalForPrisma = globalThis as unknown as {
  prisma: Client | undefined;
};

export const prisma = globalForPrisma.prisma ?? createClient();

if (process.env.NODE_ENV !== 'production') globalForPrisma.prisma = prisma;

export default prisma;
