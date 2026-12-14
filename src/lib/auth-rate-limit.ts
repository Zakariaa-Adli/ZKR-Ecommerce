import { isRedisConfigured, rateLimit } from './redis';
import {
  consumeRateLimit,
  createRateLimitStore,
  pruneRateLimitStore,
  type RateLimitDecision,
} from './rate-limit-core';

/**
 * Shared rate limiter for authentication endpoints.
 *
 * - With REDIS_URL set, the counter is shared across instances.
 * - Without Redis, a bounded in-memory window per process is used.
 *
 * Authentication must never fail open just because Redis is unavailable, so
 * the in-memory fallback still enforces the limit.
 */

const memoryStore = createRateLimitStore();
const MAX_MEMORY_ENTRIES = 5000;

export type AuthRateLimitOptions = {
  limit: number;
  windowSeconds: number;
};

export async function checkAuthRateLimit(
  key: string,
  { limit, windowSeconds }: AuthRateLimitOptions
): Promise<RateLimitDecision> {
  if (isRedisConfigured()) {
    const result = await rateLimit(key, limit, windowSeconds);

    return {
      success: result.success,
      remaining: result.remaining,
      retryAfterSeconds: result.success ? windowSeconds : windowSeconds,
    };
  }

  if (memoryStore.size > MAX_MEMORY_ENTRIES) {
    pruneRateLimitStore(memoryStore);
  }

  return consumeRateLimit(memoryStore, key, limit, windowSeconds * 1000);
}

export const AUTH_RATE_LIMITS = {
  loginIp: { limit: 30, windowSeconds: 5 * 60 },
  loginEmail: { limit: 10, windowSeconds: 15 * 60 },
  registerIp: { limit: 5, windowSeconds: 10 * 60 },
  forgotIp: { limit: 5, windowSeconds: 15 * 60 },
  forgotEmail: { limit: 3, windowSeconds: 15 * 60 },
  resetIp: { limit: 10, windowSeconds: 15 * 60 },
} as const;
