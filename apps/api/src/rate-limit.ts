import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';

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

/** Redis when `REDIS_URL` is set and non-empty, otherwise in-process. */
export function createRateLimiterFromEnv(
  rate: RateLimit,
  prefix: string,
  env: NodeJS.ProcessEnv = process.env,
): RateLimiter {
  return env.REDIS_URL
    ? createRedisRateLimiter(new Redis(env.REDIS_URL, { maxRetriesPerRequest: 2 }), rate, prefix)
    : createMemoryRateLimiter(rate);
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
