import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { afterAll, describe, expect, it } from 'vitest';
import {
  createMemoryRateLimiter,
  createRateLimiterFromEnv,
  createRedisRateLimiter,
  createTokenBucket,
  withFallback,
  type RateLimiter,
} from './rate-limit';
import { localRedisUrl } from './test/redis';

const redisUrl = localRedisUrl();

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

async function hits(limiter: RateLimiter, key: string, count: number) {
  const results: boolean[] = [];
  for (let i = 0; i < count; i++) results.push(await limiter.hit(key));
  return results;
}

function slidingWindowContract(name: string, make: (now: () => number) => RateLimiter) {
  describe(name, () => {
    it('allows up to the limit per window, then refuses', async () => {
      const time = clock();
      const limiter = make(time.now);
      const key = randomUUID();

      expect(await hits(limiter, key, 4)).toEqual([true, true, true, false]);
      expect(await limiter.hit(randomUUID())).toBe(true);
      await limiter.close();
    });

    it('slides: a hit frees up once it is older than the window', async () => {
      const time = clock();
      const limiter = make(time.now);
      const key = randomUUID();
      await hits(limiter, key, 2);
      time.advance(500);
      await limiter.hit(key);
      expect(await limiter.hit(key)).toBe(false);

      time.advance(501);
      expect(await hits(limiter, key, 3)).toEqual([true, true, false]);
      await limiter.close();
    });

    it('does not count refused hits', async () => {
      const time = clock();
      const limiter = make(time.now);
      const key = randomUUID();
      await hits(limiter, key, 10);

      time.advance(1_001);
      expect(await hits(limiter, key, 4)).toEqual([true, true, true, false]);
      await limiter.close();
    });
  });
}

const rate = { limit: 3, windowMs: 1_000 };

slidingWindowContract('memory rate limiter', (now) => createMemoryRateLimiter(rate, now));

describe.skipIf(!redisUrl)('redis rate limiter (local REDIS_URL)', () => {
  slidingWindowContract('sliding window in Redis', (now) =>
    createRedisRateLimiter(new Redis(redisUrl ?? ''), rate, `test-${randomUUID()}`, now),
  );

  const shared = `test-${randomUUID()}`;
  const limiters: RateLimiter[] = [];
  afterAll(() => Promise.all(limiters.map((l) => l.close())));

  it('shares the window across instances', async () => {
    const a = createRedisRateLimiter(new Redis(redisUrl ?? ''), rate, shared);
    const b = createRedisRateLimiter(new Redis(redisUrl ?? ''), rate, shared);
    limiters.push(a, b);

    expect([await a.hit('ip'), await b.hit('ip'), await a.hit('ip')]).toEqual([true, true, true]);
    expect(await b.hit('ip')).toBe(false);
  });
});

describe('createRateLimiterFromEnv', () => {
  it('uses the in-process limiter when REDIS_URL is unset or empty', async () => {
    for (const env of [{}, { REDIS_URL: '' }]) {
      const limiter = createRateLimiterFromEnv({ limit: 1, windowMs: 60_000 }, 'x', env);
      expect(await hits(limiter, 'k', 2)).toEqual([true, false]);
      await limiter.close();
    }
  });
});

describe('withFallback', () => {
  it('limits in-process when the primary limiter errors, and reports the error', async () => {
    const errors: unknown[] = [];
    const broken: RateLimiter = {
      hit: () => Promise.reject(new Error('OOM command not allowed')),
      close: async () => undefined,
    };
    const limiter = withFallback(broken, createMemoryRateLimiter(rate), (e) => errors.push(e));

    expect(await hits(limiter, 'ip', 4)).toEqual([true, true, true, false]);
    expect(errors).toHaveLength(4);
  });

  it('uses the primary while it works', async () => {
    const primary = createMemoryRateLimiter({ limit: 1, windowMs: 60_000 });
    const limiter = withFallback(primary, createMemoryRateLimiter(rate), () => undefined);

    expect(await hits(limiter, 'ip', 2)).toEqual([true, false]);
  });
});

describe('createRateLimiterFromEnv with an unreachable Redis', () => {
  it('falls back to the in-process limit', async () => {
    const errors: unknown[] = [];
    const limiter = createRateLimiterFromEnv(
      { limit: 2, windowMs: 60_000 },
      `test-${randomUUID()}`,
      { REDIS_URL: 'redis://127.0.0.1:1' },
      (e) => errors.push(e),
    );

    expect(await hits(limiter, 'ip', 3)).toEqual([true, true, false]);
    expect(errors.length).toBeGreaterThan(0);
    await limiter.close();
  }, 20_000);
});

describe('token bucket', () => {
  it('allows a burst up to capacity, then refills at the given rate', () => {
    const time = clock();
    const bucket = createTokenBucket(10, 5, time.now);

    expect(bucket.take(10)).toBe(true);
    expect(bucket.take(1)).toBe(false);
    time.advance(200);
    expect(bucket.take(1)).toBe(true);
    expect(bucket.take(1)).toBe(false);
    time.advance(10_000);
    expect(bucket.take(10)).toBe(true);
    expect(bucket.take(1)).toBe(false);
  });
});
