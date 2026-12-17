import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { afterEach, describe, expect, it } from 'vitest';
import { localRedisUrl } from '../test/redis';
import { settle } from '../test/ws';
import {
  createRedisSocketSlots,
  createSocketSlotsFromEnv,
  type RedisSocketSlotsOptions,
  type SocketSlots,
} from './socket-slots';

const redisUrl = localRedisUrl();

async function claims(slots: SocketSlots, ip: string, count: number) {
  const results: ((() => void) | null)[] = [];
  for (let i = 0; i < count; i++) results.push(await slots.claim(ip));
  return results;
}

describe('createSocketSlotsFromEnv', () => {
  it('has no cross-instance slots without REDIS_URL', () => {
    expect(createSocketSlotsFromEnv(8, {})).toBeNull();
    expect(createSocketSlotsFromEnv(8, { REDIS_URL: '' })).toBeNull();
  });

  it('allows claims and reports the error while Redis is unreachable', async () => {
    const errors: unknown[] = [];
    const slots = createSocketSlotsFromEnv(1, { REDIS_URL: 'redis://127.0.0.1:1' }, (e) =>
      errors.push(e),
    );

    if (!slots) throw new Error('expected Redis slots');
    const results = await claims(slots, 'ip', 3);
    expect(results.every((release) => typeof release === 'function')).toBe(true);
    expect(errors.length).toBeGreaterThan(0);
    await slots.close();
  }, 20_000);
});

describe.skipIf(!redisUrl)('redis socket slots (local REDIS_URL)', () => {
  let open: SocketSlots[] = [];
  const ip = '203.0.113.7';

  afterEach(async () => {
    await Promise.allSettled(open.map((s) => s.close()));
    open = [];
  });

  /** One gateway instance's slots, with its own Redis connection. */
  function instance(prefix: string, options: Partial<RedisSocketSlotsOptions> = {}) {
    const redis = new Redis(redisUrl ?? '');
    const slots = createRedisSocketSlots(redis, { limit: 3, prefix, ...options });
    open.push(slots);
    return { slots, redis };
  }

  it('shares the limit across instances, and a release frees a slot', async () => {
    const prefix = `test-${randomUUID()}`;
    const a = instance(prefix).slots;
    const b = instance(prefix).slots;

    const [first] = await claims(a, ip, 2);
    expect(await b.claim(ip)).not.toBeNull();
    expect(await b.claim(ip)).toBeNull();
    expect(await a.claim('198.51.100.1')).not.toBeNull();

    first?.();
    first?.();
    await settle(50);
    expect(await claims(b, ip, 2)).toEqual([expect.any(Function), null]);
  });

  it('frees the slots of an instance that died once they expire', async () => {
    const prefix = `test-${randomUUID()}`;
    const survivor = instance(prefix).slots;
    const dying = instance(prefix, { ttlMs: 300, renewWithinMs: 100 });

    expect(await survivor.claim(ip)).not.toBeNull();
    await claims(dying.slots, ip, 2);
    dying.redis.disconnect();
    expect(await survivor.claim(ip)).toBeNull();

    await settle(400);
    expect(await claims(survivor, ip, 3)).toEqual([
      expect.any(Function),
      expect.any(Function),
      null,
    ]);
  });

  it('lets the whole key expire, so idle IPs leave nothing behind', async () => {
    const prefix = `test-${randomUUID()}`;
    const { slots, redis } = instance(prefix, { ttlMs: 5_000 });

    await slots.claim(ip);
    const left = await redis.pttl(`${prefix}:${ip}`);
    expect(left).toBeGreaterThan(0);
    expect(left).toBeLessThanOrEqual(5_000);
  });

  it('renews the slots it holds, so a long-lived socket keeps counting', async () => {
    const prefix = `test-${randomUUID()}`;
    const holder = instance(prefix, { ttlMs: 300, renewWithinMs: 100 }).slots;
    const other = instance(prefix).slots;

    await claims(holder, ip, 3);
    await settle(700);
    expect(await other.claim(ip)).toBeNull();
  });

  it('renews only the slots still held', async () => {
    const prefix = `test-${randomUUID()}`;
    const holder = instance(prefix, { ttlMs: 300, renewWithinMs: 100 }).slots;
    const other = instance(prefix).slots;

    const [kept, released] = await claims(holder, ip, 2);
    expect(kept).not.toBeNull();
    released?.();
    await settle(500);
    expect(await claims(other, ip, 3)).toEqual([expect.any(Function), expect.any(Function), null]);
  });
});
