import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { errorSummary } from './log';

/** A per-key limit of `limit` hits in any sliding `windowMs` (ADR-007). */
export interface RateLimit {
  limit: number;
  windowMs: number;
}

export interface RateLimiter {
  /** Records a hit for `key`. Returns false, without recording it, when over the limit. */
  hit(key: string): Promise<boolean>;
  close(): Promise<void>;
}

/** ADR-007: WebSocket connections per IP. */
export const WS_CONNECTIONS_PER_IP: RateLimit = { limit: 60, windowMs: 60_000 };

/** ADR-007: board creations per IP. */
export const BOARD_CREATIONS_PER_IP: RateLimit = { limit: 20, windowMs: 60_000 };

/** ADR-007: REST requests per IP. */
export const REST_REQUESTS_PER_IP: RateLimit = { limit: 120, windowMs: 60_000 };

/** In-process sliding-window log, for local dev and tests (no `REDIS_URL`). */
export function createMemoryRateLimiter(
  { limit, windowMs }: RateLimit,
  now: () => number = Date.now,
): RateLimiter {
  const hits = new Map<string, number[]>();
  return {
    async hit(key) {
      const t = now();
      const recent = (hits.get(key) ?? []).filter((at) => at > t - windowMs);
      const allowed = recent.length < limit;
      if (allowed) recent.push(t);
      if (recent.length > 0) hits.set(key, recent);
      else hits.delete(key);
      return allowed;
    },
    async close() {
      hits.clear();
    },
  };
}

/** Sliding-window log in a sorted set; one EVAL (one Upstash command) per hit. */
const SLIDING_WINDOW = `
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', tonumber(ARGV[1]) - tonumber(ARGV[2]))
if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[3]) then return 0 end
redis.call('ZADD', KEYS[1], ARGV[1], ARGV[4])
redis.call('PEXPIRE', KEYS[1], ARGV[2])
return 1
`;

/** Redis sliding window shared by every instance, keyed `rl:<prefix>:<key>`. */
export function createRedisRateLimiter(
  redis: Redis,
  { limit, windowMs }: RateLimit,
  prefix: string,
  now: () => number = Date.now,
): RateLimiter {
  return {
    async hit(key) {
      const t = now();
      const allowed = await redis.eval(
        SLIDING_WINDOW,
        1,
        `rl:${prefix}:${key}`,
        t,
        windowMs,
        limit,
        `${t}:${randomUUID()}`,
      );
      return allowed === 1;
    },
    async close() {
      await redis.quit();
    },
  };
}

/**
 * Uses `primary`, and `fallback` for any hit `primary` fails on. Upstash errors when
 * its quota is exhausted, which is exactly when a limit matters most, so a Redis
 * failure degrades to a per-instance limit instead of no limit.
 */
export function withFallback(
  primary: RateLimiter,
  fallback: RateLimiter,
  onError: (error: unknown) => void,
): RateLimiter {
  return {
    async hit(key) {
      try {
        return await primary.hit(key);
      } catch (error) {
        onError(error);
        return fallback.hit(key);
      }
    },
    async close() {
      await Promise.allSettled([primary.close(), fallback.close()]);
    },
  };
}

/**
 * Redis (falling back to in-process on errors) when `REDIS_URL` is set and
 * non-empty, otherwise in-process.
 */
export function createRateLimiterFromEnv(
  rate: RateLimit,
  prefix: string,
  env: NodeJS.ProcessEnv = process.env,
  onError: (error: unknown) => void = (error) =>
    console.log(JSON.stringify({ event: 'rate_limit_fallback', prefix, ...errorSummary(error) })),
): RateLimiter {
  if (!env.REDIS_URL) return createMemoryRateLimiter(rate);
  // No offline queue: while Redis is unreachable, hits fail fast to the fallback
  // instead of stalling every upgrade. Connection errors surface through `onError`.
  const redis = new Redis(env.REDIS_URL, { maxRetriesPerRequest: 2, enableOfflineQueue: false });
  redis.on('error', () => undefined);
  return withFallback(
    createRedisRateLimiter(redis, rate, prefix),
    createMemoryRateLimiter(rate),
    onError,
  );
}

/** A token bucket for one connection: up to `capacity` at once, refilled at `perSecond`. */
export interface TokenBucket {
  take(amount: number): boolean;
}

export function createTokenBucket(
  capacity: number,
  perSecond: number,
  now: () => number = Date.now,
): TokenBucket {
  let tokens = capacity;
  let last = now();
  return {
    take(amount) {
      const t = now();
      tokens = Math.min(capacity, tokens + ((t - last) / 1000) * perSecond);
      last = t;
      if (tokens < amount) return false;
      tokens -= amount;
      return true;
    },
  };
}
