/**
 * In-memory fixed-window rate limiter.
 *
 * This works without Redis, which the project does not always configure. It is
 * per-process, so it is a best-effort guard: a multi-instance deployment should
 * set REDIS_URL, and the wrapper in auth-rate-limit.ts then uses Redis.
 *
 * The pure store/clock API keeps the behaviour testable.
 */

export type RateLimitEntry = {
  count: number;
  resetAt: number;
};

export type RateLimitStore = Map<string, RateLimitEntry>;

export type RateLimitDecision = {
  success: boolean;
  remaining: number;
  retryAfterSeconds: number;
};

export function createRateLimitStore(): RateLimitStore {
  return new Map();
}

export function consumeRateLimit(
  store: RateLimitStore,
  key: string,
  limit: number,
  windowMs: number,
  now: number = Date.now()
): RateLimitDecision {
  const safeLimit = Math.max(1, Math.floor(limit));
  const safeWindow = Math.max(1000, Math.floor(windowMs));
  const entry = store.get(key);

  if (!entry || entry.resetAt <= now) {
    store.set(key, { count: 1, resetAt: now + safeWindow });

    return {
      success: true,
      remaining: safeLimit - 1,
      retryAfterSeconds: Math.ceil(safeWindow / 1000),
    };
  }

  if (entry.count >= safeLimit) {
    return {
      success: false,
      remaining: 0,
      retryAfterSeconds: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)),
    };
  }

  entry.count += 1;

  return {
    success: true,
    remaining: safeLimit - entry.count,
    retryAfterSeconds: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)),
  };
}

export function pruneRateLimitStore(
  store: RateLimitStore,
  now: number = Date.now()
): void {
  for (const [key, entry] of store) {
    if (entry.resetAt <= now) store.delete(key);
  }
}
