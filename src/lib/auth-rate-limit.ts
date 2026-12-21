import { isRedisConfigured, rateLimit } from './redis';
import {
  consumeRateLimit,
  createRateLimitStore,
  pruneRateLimitStore,
  type RateLimitDecision,
} from './rate-limit-core';

/**
 * Shared fixed-window rate limiter.
 *
 * - With REDIS_URL set, one atomic Redis script keeps the counter shared
 *   across instances.
 * - Without Redis, or if Redis fails, a bounded in-memory window per process
 *   still enforces the limit.
 * - Security-sensitive callers must never fail open because Redis is down, so
 *   a degraded Redis response falls through to the in-memory limiter.
 */

const memoryStore = createRateLimitStore();
const MAX_MEMORY_ENTRIES = 5000;

export type RateLimitOptions = {
  limit: number;
  windowSeconds: number;
};

function checkMemoryRateLimit(
  key: string,
  { limit, windowSeconds }: RateLimitOptions
): RateLimitDecision {
  if (memoryStore.size > MAX_MEMORY_ENTRIES) {
    pruneRateLimitStore(memoryStore);
  }

  return consumeRateLimit(memoryStore, key, limit, windowSeconds * 1000);
}

export async function checkSharedRateLimit(
  key: string,
  options: RateLimitOptions
): Promise<RateLimitDecision> {
  if (isRedisConfigured()) {
    const result = await rateLimit(key, options.limit, options.windowSeconds);

    if (!result.degraded) {
      return {
        success: result.success,
        remaining: result.remaining,
        retryAfterSeconds: Math.max(
          1,
          Math.ceil(result.reset - Date.now() / 1000)
        ),
      };
    }
  }

  return checkMemoryRateLimit(key, options);
}

export const checkAuthRateLimit = checkSharedRateLimit;

export const AUTH_RATE_LIMITS = {
  loginIp: { limit: 30, windowSeconds: 5 * 60 },
  loginEmail: { limit: 10, windowSeconds: 15 * 60 },
  registerIp: { limit: 5, windowSeconds: 10 * 60 },
  forgotIp: { limit: 5, windowSeconds: 15 * 60 },
  forgotEmail: { limit: 3, windowSeconds: 15 * 60 },
  resetIp: { limit: 10, windowSeconds: 15 * 60 },
  checkoutIp: { limit: 30, windowSeconds: 10 * 60 },
  checkoutUser: { limit: 15, windowSeconds: 10 * 60 },
  demoCheckoutIp: { limit: 20, windowSeconds: 10 * 60 },
  demoCheckoutUser: { limit: 10, windowSeconds: 10 * 60 },
  refundAdmin: { limit: 20, windowSeconds: 10 * 60 },
  trackIp: { limit: 30, windowSeconds: 10 * 60 },
} as const;
