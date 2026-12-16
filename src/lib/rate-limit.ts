type Bucket = { count: number; windowStart: number };

export type RateLimitDecision = {
  allowed: boolean;
  remaining: number;
  resetAt: number;
  retryAfterSeconds: number;
};

/**
 * Small in-process fixed-window limiter for operational endpoints. It is a
 * best-effort layer; edge platform rate limiting should still be configured.
 */
export class InMemoryRateLimiter {
  private buckets = new Map<string, Bucket>();
  constructor(private maxBuckets = 1000) {}

  check(
    key: string,
    options: { limit: number; windowMs: number; now?: number }
  ): RateLimitDecision {
    const now = options.now ?? Date.now();
    const existing = this.buckets.get(key);
    let bucket = existing;

    if (!bucket || now - bucket.windowStart >= options.windowMs) {
      bucket = { count: 0, windowStart: now };
      this.buckets.set(key, bucket);
      if (this.buckets.size > this.maxBuckets) {
        const oldestKey = this.buckets.keys().next().value;
        if (oldestKey) this.buckets.delete(oldestKey);
      }
    }

    const resetAt = bucket.windowStart + options.windowMs;
    if (bucket.count >= options.limit) {
      return {
        allowed: false,
        remaining: 0,
        resetAt,
        retryAfterSeconds: Math.max(1, Math.ceil((resetAt - now) / 1000)),
      };
    }

    bucket.count += 1;
    return {
      allowed: true,
      remaining: Math.max(0, options.limit - bucket.count),
      resetAt,
      retryAfterSeconds: 0,
    };
  }

  reset(): void {
    this.buckets.clear();
  }
}

export const operationalRateLimiter = new InMemoryRateLimiter();

export function getRequestRateLimitKey(
  headers: Headers,
  bucket: string
): string {
  const forwarded = headers.get('x-forwarded-for');
  const ip =
    forwarded?.split(',')[0]?.trim() ||
    headers.get('x-real-ip') ||
    'unknown-client';
  return `${bucket}:${ip}`;
}
