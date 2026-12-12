/**
 * Web-standard sliding-window rate limiter for Cloudflare Workers.
 * Mirrors `server/rateLimit.ts` behavior per Worker isolate.
 */

export interface WorkerRateLimitOptions {
  namespace: string;
  maxRequests: number;
  windowMs: number;
  nowMs?: number;
}

export interface WorkerRateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
  limit: number;
}

interface RateLimitBucket {
  timestamps: number[];
}

const buckets = new Map<string, RateLimitBucket>();

export function getWorkerClientIdentifier(request: Request): string {
  const cfConnectingIp = request.headers.get('cf-connecting-ip');
  if (cfConnectingIp && cfConnectingIp.trim().length > 0) {
    return cfConnectingIp.trim();
  }

  const forwarded = request.headers.get('x-forwarded-for');
  if (forwarded && forwarded.trim().length > 0) {
    return forwarded.split(',')[0].trim();
  }

  const realIp = request.headers.get('x-real-ip');
  if (realIp && realIp.trim().length > 0) {
    return realIp.trim();
  }

  return 'unknown-client';
}

export function checkWorkerRateLimit(
  request: Request,
  options: WorkerRateLimitOptions
): WorkerRateLimitResult {
  const clientIp = getWorkerClientIdentifier(request);
  const key = `${options.namespace}:${clientIp}`;
  const now = options.nowMs ?? Date.now();
  const windowStart = now - options.windowMs;

  let bucket = buckets.get(key);
  if (!bucket) {
    bucket = { timestamps: [] };
    buckets.set(key, bucket);
  }

  bucket.timestamps = bucket.timestamps.filter((ts) => ts > windowStart);

  if (bucket.timestamps.length >= options.maxRequests) {
    const oldestInWindow = bucket.timestamps[0] || now;
    const retryAfterMs = Math.max(1000, options.windowMs - (now - oldestInWindow));
    const retryAfterSeconds = Math.ceil(retryAfterMs / 1000);
    return {
      allowed: false,
      remaining: 0,
      retryAfterSeconds,
      limit: options.maxRequests,
    };
  }

  bucket.timestamps.push(now);

  if (buckets.size > 5000) {
    for (const [k, v] of buckets.entries()) {
      const active = v.timestamps.filter((ts) => ts > now - 3600_000);
      if (active.length === 0) {
        buckets.delete(k);
      } else {
        v.timestamps = active;
      }
    }
  }

  return {
    allowed: true,
    remaining: Math.max(0, options.maxRequests - bucket.timestamps.length),
    retryAfterSeconds: 0,
    limit: options.maxRequests,
  };
}

export function applyWorkerRateLimitHeaders(
  headers: Headers,
  result: WorkerRateLimitResult
): void {
  headers.set('X-RateLimit-Limit', String(result.limit));
  headers.set('X-RateLimit-Remaining', String(result.remaining));
  if (!result.allowed && result.retryAfterSeconds > 0) {
    headers.set('Retry-After', String(result.retryAfterSeconds));
  }
}

export function resetWorkerRateLimits(): void {
  buckets.clear();
}
