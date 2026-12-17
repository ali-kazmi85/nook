import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { Redis } from 'ioredis';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCommandRedis, quitRedis } from '../rate-limit';
import { localRedisUrl } from '../test/redis';
import { settle } from '../test/ws';
import {
  createRedisSocketSlots,
  createSocketSlotsOn,
  type RedisSocketSlotsOptions,
  type SocketSlots,
} from './socket-slots';

const redisUrl = localRedisUrl();

async function claims(slots: SocketSlots, ip: string, count: number) {
  const results: ((() => void) | null)[] = [];
  for (let i = 0; i < count; i++) results.push(await slots.claim(ip));
  return results;
}

/** A Redis that is always ready and records the commands sent to it. */
function stubRedis() {
  const removed: string[] = [];
  const pipeline = {
    zrem(_key: string, member: string) {
      removed.push(member);
      return pipeline;
    },
    exec: vi.fn(async () => []),
  };
  const redis = Object.assign(new EventEmitter(), {
    status: 'ready',
    eval: vi.fn(async () => 1),
    zrem: vi.fn(async () => 1),
    pipeline: () => pipeline,
    quit: vi.fn(async () => 'OK'),
  });
  return { redis, stub: redis as unknown as Redis, removed, pipeline };
}

describe('a claim that fails (#128)', () => {
  it('removes its member behind a claim that timed out, which may still run in Redis', async () => {
    const { redis, stub } = stubRedis();
    redis.eval.mockRejectedValueOnce(new Error('Command timed out'));
    const errors: unknown[] = [];
    const slots = createRedisSocketSlots(stub, {
      limit: 2,
      prefix: 'ws-open',
      onError: (error) => errors.push(error),
    });

    const release = await slots.claim('ip');
    expect(typeof release).toBe('function');
    expect(errors).toHaveLength(1);
    const member = (redis.eval.mock.calls[0] as unknown[])[6];
    expect(redis.zrem.mock.calls).toEqual([['ws-open:ip', member]]);
  });

  it('sends the ZREM again on the next ready when the connection dropped before the EVAL timed out', async () => {
    const { redis, stub } = stubRedis();
    redis.eval.mockRejectedValueOnce(new Error('Command timed out'));
    redis.zrem.mockRejectedValueOnce(new Error("Stream isn't writeable"));
    redis.status = 'reconnecting';
    const slots = createRedisSocketSlots(stub, { limit: 2, prefix: 'ws-open' });

    await slots.claim('ip');
    await new Promise((resolve) => setImmediate(resolve));
    expect(redis.zrem).toHaveBeenCalledTimes(1);

    redis.status = 'ready';
    redis.emit('ready');
    const member = (redis.eval.mock.calls[0] as unknown[])[6];
    expect(redis.zrem.mock.calls).toEqual([
      ['ws-open:ip', member],
      ['ws-open:ip', member],
    ]);
    redis.emit('ready');
    expect(redis.zrem).toHaveBeenCalledTimes(2);
  });

  it('gives up on a ZREM that Redis itself refused', async () => {
    const { redis, stub } = stubRedis();
    redis.eval.mockRejectedValueOnce(new Error('Command timed out'));
    redis.zrem.mockRejectedValueOnce(new Error('ERR max requests limit exceeded'));
    const slots = createRedisSocketSlots(stub, { limit: 2, prefix: 'ws-open' });

    await slots.claim('ip');
    await new Promise((resolve) => setImmediate(resolve));
    redis.emit('ready');
    expect(redis.zrem).toHaveBeenCalledTimes(1);
  });

  it('sends nothing more after a claim that failed otherwise', async () => {
    const { redis, stub } = stubRedis();
    redis.eval.mockRejectedValueOnce(new Error('ERR max requests limit exceeded'));
    const slots = createRedisSocketSlots(stub, { limit: 2, prefix: 'ws-open' });

    expect(typeof (await slots.claim('ip'))).toBe('function');
    expect(redis.zrem).not.toHaveBeenCalled();
  });
});

describe('createSocketSlotsOn', () => {
  it('has no cross-instance slots without Redis', () => {
    expect(createSocketSlotsOn(null, 16)).toBeNull();
  });

  it('allows claims while Redis is unreachable, and logs socket_slots_fallback', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const redis = createCommandRedis('redis://127.0.0.1:1');
    const slots = createSocketSlotsOn(redis, 1);
    if (!slots) throw new Error('expected Redis slots');

    try {
      const results = await claims(slots, 'ip', 3);
      expect(results.every((release) => typeof release === 'function')).toBe(true);
      const events = log.mock.calls.map(([line]) => JSON.parse(String(line)) as { event: string });
      expect(events).toContainEqual(expect.objectContaining({ event: 'socket_slots_fallback' }));
    } finally {
      log.mockRestore();
      await slots.close();
      await quitRedis(redis);
    }
  }, 20_000);
});

describe('socket slots renewal and close', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('renews every due slot in one EVAL per tick', async () => {
    vi.useFakeTimers();
    let t = 0;
    const { redis, stub } = stubRedis();
    const slots = createRedisSocketSlots(stub, {
      limit: 16,
      prefix: 'p',
      ttlMs: 1_000,
      renewWithinMs: 200,
      now: () => t,
    });
    await claims(slots, 'a', 3);
    await claims(slots, 'b', 2);
    expect(redis.eval).toHaveBeenCalledTimes(5);

    t = 850;
    vi.advanceTimersByTime(100);
    expect(redis.eval).toHaveBeenCalledTimes(6);
    expect(redis.eval.mock.calls[5]).toHaveLength(2 + 5 * 2 + 2);

    t = 950;
    vi.advanceTimersByTime(100);
    expect(redis.eval).toHaveBeenCalledTimes(6);
    await slots.close();
  });

  it('gives back held slots in one pipeline on close, stops its timer and keeps the connection', async () => {
    vi.useFakeTimers();
    const { redis, stub, removed, pipeline } = stubRedis();
    const slots = createRedisSocketSlots(stub, { limit: 16, prefix: 'p' });
    const [first] = await claims(slots, 'a', 3);
    first?.();
    expect(vi.getTimerCount()).toBe(1);

    await slots.close();
    expect(vi.getTimerCount()).toBe(0);
    expect(removed).toHaveLength(2);
    expect(pipeline.exec).toHaveBeenCalledTimes(1);
    expect(redis.quit).not.toHaveBeenCalled();
  });
});

describe.skipIf(!redisUrl)('redis socket slots (local REDIS_URL)', () => {
  let open: SocketSlots[] = [];
  let connections: Redis[] = [];
  const ip = '203.0.113.7';

  afterEach(async () => {
    await Promise.allSettled(open.map((s) => s.close()));
    await Promise.allSettled(connections.map(quitRedis));
    open = [];
    connections = [];
  });

  function connection() {
    const redis = createCommandRedis(redisUrl ?? '');
    connections.push(redis);
    return redis;
  }

  /** One gateway instance's slots, with its own Redis connection. */
  function instance(prefix: string, options: Partial<RedisSocketSlotsOptions> = {}) {
    const redis = connection();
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

  it('waits for a connection that is still being set up instead of falling back', async () => {
    const prefix = `test-${randomUUID()}`;
    const errors: unknown[] = [];
    const { slots, redis } = instance(prefix, { onError: (e) => errors.push(e) });
    expect(redis.status).not.toBe('ready');

    expect(await slots.claim(ip)).not.toBeNull();
    expect(errors).toEqual([]);
    expect(await redis.zcard(`${prefix}:${ip}`)).toBe(1);
  });

  it('never shortens the key expiry set by an instance with a longer TTL', async () => {
    const prefix = `test-${randomUUID()}`;
    const long = instance(prefix, { ttlMs: 60_000 });
    const short = instance(prefix, { ttlMs: 300 }).slots;

    await long.slots.claim(ip);
    await short.claim(ip);
    expect(await long.redis.pttl(`${prefix}:${ip}`)).toBeGreaterThan(50_000);
  });

  it('removes its held slots from Redis on close', async () => {
    const prefix = `test-${randomUUID()}`;
    const { slots, redis } = instance(prefix);
    await claims(slots, ip, 2);

    await slots.close();
    expect(await redis.zcard(`${prefix}:${ip}`)).toBe(0);
  });
});
