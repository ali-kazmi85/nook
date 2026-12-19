import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { errorSummary } from './log';
import { REDIS_TIMEOUTS } from './redis';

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

/**
 * In-process sliding-window log: the limiter without `REDIS_URL`, the fallback when
 * Redis fails, and the per-instance beacon limit (#27). Bounded by the clients seen in
 * the last window: at most once a window, a hit sweeps out every key whose newest hit
 * has left it, so one-off addresses don't stay for the life of the instance. `hits` is
 * a parameter only so tests can see what is kept.
 */
export function createMemoryRateLimiter(
  { limit, windowMs }: RateLimit,
  now: () => number = Date.now,
  hits: Map<string, number[]> = new Map(),
): RateLimiter {
  let sweptAt = now();
  return {
    async hit(key) {
      const t = now();
      if (t - sweptAt >= windowMs) {
        sweptAt = t;
        for (const [other, times] of hits) {
          if ((times.at(-1) ?? -Infinity) <= t - windowMs) hits.delete(other);
        }
      }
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

/**
 * Redis sliding window shared by every instance, keyed `rl:<prefix>:<key>`. The
 * connection belongs to the caller: `close` leaves it open.
 */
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
    async close() {},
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
 * A connection for Redis commands (not pub/sub). No offline queue: while Redis is
 * unreachable, commands fail fast to their in-process fallback instead of stalling
 * every request, and the command timeout does the same while Redis stops answering
 * on a connection that still looks ready (#128). Connection errors surface through
 * the failed commands.
 */
export function createCommandRedis(url: string): Redis {
  const redis = new Redis(url, {
    maxRetriesPerRequest: 2,
    enableOfflineQueue: false,
    ...REDIS_TIMEOUTS,
  });
  redis.on('error', () => undefined);
  return redis;
}

/**
 * Closes `redis`, waiting for replies to commands already sent; drops it if it is down
 * or doesn't answer the QUIT in time (#128).
 */
export async function quitRedis(redis: Redis): Promise<void> {
  if (redis.status === 'end') return;
  // Not `once(redis, 'end')`: that rejects on the 'error' a dropped connection emits.
  const ended = new Promise<void>((resolve) => redis.once('end', resolve));
  // quit() refuses while disconnected (no offline queue); drop the connection then.
  await redis.quit().catch(() => redis.disconnect());
  await ended;
}

function logFallback(prefix: string) {
  return (error: unknown) =>
    console.log(JSON.stringify({ event: 'rate_limit_fallback', prefix, ...errorSummary(error) }));
}

/**
 * Redis on `redis` (falling back to in-process on errors), or in-process without
 * it. Closing the limiter leaves `redis` open.
 */
export function createRateLimiterOn(
  redis: Redis | null,
  rate: RateLimit,
  prefix: string,
  onError: (error: unknown) => void = logFallback(prefix),
): RateLimiter {
  if (!redis) return createMemoryRateLimiter(rate);
  return withFallback(
    createRedisRateLimiter(redis, rate, prefix),
    createMemoryRateLimiter(rate),
    onError,
  );
}

/**
 * Redis (falling back to in-process on errors) on its own connection when
 * `REDIS_URL` is set and non-empty, otherwise in-process.
 */
export function createRateLimiterFromEnv(
  rate: RateLimit,
  prefix: string,
  env: NodeJS.ProcessEnv = process.env,
  onError: (error: unknown) => void = logFallback(prefix),
): RateLimiter {
  if (!env.REDIS_URL) return createMemoryRateLimiter(rate);
  const redis = createCommandRedis(env.REDIS_URL);
  const limiter = createRateLimiterOn(redis, rate, prefix, onError);
  return {
    hit: (key) => limiter.hit(key),
    async close() {
      await limiter.close();
      await quitRedis(redis);
    },
  };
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
