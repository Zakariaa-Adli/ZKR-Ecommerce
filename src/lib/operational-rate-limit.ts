import redisClient, { isRedisConfigured } from './redis';
import { InMemoryRateLimiter } from './rate-limit';

type RedisLike = {
  eval(
    script: string,
    numKeys: number,
    ...args: Array<string | number>
  ): Promise<unknown>;
};

export const REDIS_FIXED_WINDOW_SCRIPT = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[2])
end
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[2])
  ttl = tonumber(ARGV[2])
end
return {current, ttl}
`;

export type OperationalRateLimitDecision =
  | { allowed: true; remaining: number; retryAfterSeconds: 0 }
  | {
      allowed: false;
      status: 429 | 503;
      remaining: 0;
      retryAfterSeconds: number;
      reason: 'RATE_LIMITED' | 'RATE_LIMIT_UNAVAILABLE';
    };

export type ControlledEnv = Record<string, string | undefined>;

export type OperationalRateLimiterConfig = {
  redis?: RedisLike | null;
  env?: ControlledEnv;
  memory?: InMemoryRateLimiter;
};

/**
 * Shared rate limiter for operational endpoints.
 *
 * - With a Redis client, one atomic Lua script increments the window and sets
 *   its expiry, so multiple instances share the limit.
 * - In production, a missing or failing Redis fails closed with 503.
 * - Outside production, an in-memory limiter keeps local development usable.
 */
export class OperationalRedisRateLimiter {
  private memory: InMemoryRateLimiter;

  constructor(private config: OperationalRateLimiterConfig = {}) {
    this.memory = config.memory ?? new InMemoryRateLimiter();
  }

  private resolveRedis(): RedisLike | null {
    if (this.config.redis !== undefined) return this.config.redis;
    return isRedisConfigured() ? (redisClient as unknown as RedisLike | null) : null;
  }

  async check(
    key: string,
    options: { limit: number; windowMs: number; now?: number }
  ): Promise<OperationalRateLimitDecision> {
    const env = this.config.env ?? process.env;
    const now = options.now ?? Date.now();
    const redis = this.resolveRedis();

    if (redis) {
      try {
        const raw = await redis.eval(
          REDIS_FIXED_WINDOW_SCRIPT,
          1,
          key,
          String(Math.max(1, Math.floor(options.limit))),
          String(Math.max(1000, Math.floor(options.windowMs)))
        );
        const tuple = Array.isArray(raw) ? raw : null;
        const count = Number(tuple?.[0]);
        const ttlMs = Number(tuple?.[1]);
        if (!Number.isFinite(count)) {
          throw new Error('INVALID_REDIS_RATE_LIMIT_RESPONSE');
        }
        if (count > options.limit) {
          const ttl = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : options.windowMs;
          return {
            allowed: false,
            status: 429,
            remaining: 0,
            retryAfterSeconds: Math.max(1, Math.ceil(ttl / 1000)),
            reason: 'RATE_LIMITED',
          };
        }
        return {
          allowed: true,
          remaining: Math.max(0, options.limit - count),
          retryAfterSeconds: 0,
        };
      } catch {
        if (env.NODE_ENV === 'production') {
          return {
            allowed: false,
            status: 503,
            remaining: 0,
            retryAfterSeconds: 1,
            reason: 'RATE_LIMIT_UNAVAILABLE',
          };
        }
      }
    } else if (env.NODE_ENV === 'production') {
      return {
        allowed: false,
        status: 503,
        remaining: 0,
        retryAfterSeconds: 1,
        reason: 'RATE_LIMIT_UNAVAILABLE',
      };
    }

    const decision = this.memory.check(key, {
      limit: options.limit,
      windowMs: options.windowMs,
      now,
    });
    if (!decision.allowed) {
      return {
        allowed: false,
        status: 429,
        remaining: 0,
        retryAfterSeconds: decision.retryAfterSeconds,
        reason: 'RATE_LIMITED',
      };
    }
    return {
      allowed: true,
      remaining: decision.remaining,
      retryAfterSeconds: 0,
    };
  }
}

export const operationalRateLimit = new OperationalRedisRateLimiter();

/**
 * Trusts only an explicitly configured client-IP header (for example a proxy
 * that overwrites the header). Arbitrary x-forwarded-for values are ignored.
 */
const UNTRUSTED_IP_HEADERS = new Set(['x-forwarded-for', 'x-real-ip', 'forwarded']);

export function getTrustedClientIp(
  headers: Headers,
  env: ControlledEnv = process.env
): string {
  const configured = env.OPERATIONAL_CLIENT_IP_HEADER?.trim().toLowerCase();
  if (
    !configured ||
    !/^[a-z0-9-]+$/.test(configured) ||
    UNTRUSTED_IP_HEADERS.has(configured)
  ) {
    return 'unknown-client';
  }
  const raw = headers.get(configured);
  const first = raw?.split(',')[0]?.trim();
  if (!first) return 'unknown-client';
  return first.slice(0, 128);
}

export function operationalRateLimitKey(
  bucket: string,
  phase: 'pre_auth' | 'post_auth',
  headers: Headers,
  env: ControlledEnv = process.env
): string {
  return `ops:${bucket}:${phase}:${getTrustedClientIp(headers, env)}`;
}

export type OperationalGateResult =
  | { ok: true }
  | {
      ok: false;
      status: 429 | 503;
      retryAfterSeconds: number;
      error: string;
    };

export async function enforceOperationalRateLimit(input: {
  bucket: string;
  phase: 'pre_auth' | 'post_auth';
  headers: Headers;
  limit: number;
  windowMs: number;
  limiter?: OperationalRedisRateLimiter;
  env?: ControlledEnv;
}): Promise<OperationalGateResult> {
  const decision = await (input.limiter ?? operationalRateLimit).check(
    operationalRateLimitKey(
      input.bucket,
      input.phase,
      input.headers,
      input.env
    ),
    { limit: input.limit, windowMs: input.windowMs }
  );
  if (decision.allowed) return { ok: true };
  return {
    ok: false,
    status: decision.status,
    retryAfterSeconds: decision.retryAfterSeconds,
    error:
      decision.reason === 'RATE_LIMIT_UNAVAILABLE'
        ? 'Rate limit service unavailable'
        : 'Rate limit exceeded',
  };
}
