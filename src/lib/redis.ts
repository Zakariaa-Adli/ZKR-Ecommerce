import Redis from "ioredis";

const redisUrl = process.env.REDIS_URL;

let redis: Redis | null = null;

export function isRedisConfigured(): boolean {
  return redis !== null;
}

if (redisUrl) {
  redis = new Redis(redisUrl, {
    maxRetriesPerRequest: 0,
    lazyConnect: true,
    enableReadyCheck: false,
    connectTimeout: 1000,
  });

  redis.on("error", () => {
    // Redis failures are handled by each caller (cache calls degrade, security
    // callers fall back to an in-memory limiter instead of failing open).
  });
}

const INCR_FIXED_WINDOW_SCRIPT = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
end
local ttl = redis.call('TTL', KEYS[1])
if ttl < 0 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return {current, ttl}
`;

// ======================
// GET CACHE
// ======================

export async function cacheGet<T>(
  key: string
): Promise<T | null> {
  if (!redis) return null;

  try {
    const data = await redis.get(key);

    if (!data) return null;

    return JSON.parse(data);
  } catch {
    return null;
  }
}

// ======================
// SET CACHE
// ======================

export async function cacheSet<T>(
  key: string,
  value: T,
  ttlSeconds = 3600
) {
  if (!redis) return;

  try {
    await redis.setex(key, ttlSeconds, JSON.stringify(value));
  } catch {
    // Cache writes are best-effort.
  }
}

// ======================
// DELETE CACHE
// ======================

export async function cacheDel(key: string) {
  if (!redis) return;

  try {
    await redis.del(key);
  } catch {
    // Cache deletes are best-effort.
  }
}

// ======================
// DELETE CACHE BY PATTERN
// ======================
// Used after admin mutations (product create/update/delete) to invalidate
// every cached filter/sort combination at once, since those are cached
// under keys like `products:{...filters}` that can't be targeted by a
// single exact key. SCAN avoids blocking Redis with a full KEYS scan.

export async function cacheDelPattern(prefix: string) {
  if (!redis) return;

  try {
    let cursor = "0";
    do {
      const [nextCursor, keys] = await redis.scan(
        cursor,
        "MATCH",
        `${prefix}*`,
        "COUNT",
        100
      );
      cursor = nextCursor;
      if (keys.length > 0) {
        await redis.del(...keys);
      }
    } while (cursor !== "0");
  } catch {
    // Cache invalidation is best-effort.
  }
}

// ======================
// COUNTER
// ======================

export async function cacheIncr(key: string, ttlSeconds = 60) {
  if (!redis) return 0;

  try {
    const result = (await redis.eval(
      INCR_FIXED_WINDOW_SCRIPT,
      1,
      key,
      String(Math.max(1, Math.floor(ttlSeconds)))
    )) as unknown;

    const tuple = Array.isArray(result) ? result : null;
    const count = Number(tuple?.[0]);
    return Number.isFinite(count) ? count : 0;
  } catch {
    return 0;
  }
}

// ======================
// RATE LIMIT
// ======================
// Atomic fixed-window counter shared across instances. On Redis failure the
// result is marked `degraded` so security-sensitive callers can fall back to
// the bounded in-memory limiter instead of failing open.

export type RateLimitResult = {
  success: boolean;
  remaining: number;
  reset: number;
  degraded?: boolean;
};

export async function rateLimit(
  identifier: string,
  limit = 100,
  windowSeconds = 60
): Promise<RateLimitResult> {
  const nowSeconds = Date.now() / 1000;

  if (!redis) {
    return {
      success: true,
      remaining: limit,
      reset: nowSeconds + windowSeconds,
      degraded: true,
    };
  }

  const key = `ratelimit:${identifier}`;

  try {
    const raw = (await redis.eval(
      INCR_FIXED_WINDOW_SCRIPT,
      1,
      key,
      String(Math.max(1, Math.floor(windowSeconds)))
    )) as unknown;

    const tuple = Array.isArray(raw) ? raw : null;
    const count = Number(tuple?.[0]);
    const ttlSeconds = Number(tuple?.[1]);
    if (!Number.isFinite(count) || count < 1) {
      throw new Error("INVALID_REDIS_RATE_LIMIT_RESPONSE");
    }

    const ttl = Number.isFinite(ttlSeconds) && ttlSeconds > 0 ? ttlSeconds : windowSeconds;

    return {
      success: count <= limit,
      remaining: Math.max(0, limit - count),
      reset: nowSeconds + ttl,
    };
  } catch {
    return {
      success: true,
      remaining: limit,
      reset: nowSeconds + windowSeconds,
      degraded: true,
    };
  }
}

export default redis;
