/**
 * Token-bucket rate limiting. At stage 0 the API runs as one process, so buckets live in memory.
 * When the API runs as more than one instance, a shared-store limiter replaces this behind the
 * same interface (see docs/adr/0013).
 */
export interface RateDecision {
  allowed: boolean;
  limit: number;
  remaining: number;
  /** Seconds until the bucket is full again. */
  resetSeconds: number;
  /** Seconds to wait before the next request can pass; 0 when allowed. */
  retryAfterSeconds: number;
}

export interface RateLimiter {
  take(key: string, perMinute: number, nowMs: number): RateDecision;
}

export function createMemoryRateLimiter(options: { maxKeys?: number } = {}): RateLimiter {
  const maxKeys = options.maxKeys ?? 100_000;
  const buckets = new Map<string, { tokens: number; at: number }>();
  return {
    take(key, perMinute, nowMs) {
      const perMs = perMinute / 60_000;
      const existing = buckets.get(key);
      const bucket = existing
        ? { tokens: Math.min(perMinute, existing.tokens + Math.max(0, nowMs - existing.at) * perMs), at: Math.max(existing.at, nowMs) }
        : { tokens: perMinute, at: nowMs };
      buckets.delete(key); // re-insert so the map stays in least-recently-used order
      buckets.set(key, bucket);
      if (buckets.size > maxKeys) {
        const oldest = buckets.keys().next().value;
        if (oldest !== undefined) buckets.delete(oldest);
      }
      const allowed = bucket.tokens >= 1;
      if (allowed) bucket.tokens -= 1;
      return {
        allowed,
        limit: perMinute,
        remaining: Math.floor(bucket.tokens),
        resetSeconds: Math.ceil((perMinute - bucket.tokens) / perMs / 1000),
        retryAfterSeconds: allowed ? 0 : Math.ceil((1 - bucket.tokens) / perMs / 1000),
      };
    },
  };
}
