import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { Redis } from 'ioredis';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCommandRedis, quitRedis } from '../rate-limit';
import { localRedisUrl } from '../test/redis';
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

/**
 * The local-Redis tests run their slots on a clock they set (`t`) and fake the renew
 * interval, so neither load nor timer drift decides when a slot expires (#119). Keys
 * still expire in Redis's real time, so slot TTLs stay far longer than a test runs.
 */
describe.skipIf(!redisUrl)('redis socket slots (local REDIS_URL)', () => {
  const TTL = 60_000;
  const RENEW_WITHIN = 10_000;
  /** The renew interval: `createRedisSocketSlots` ticks twice per renew window. */
  const TICK = RENEW_WITHIN / 2;
  const ip = '203.0.113.7';
  let open: SocketSlots[] = [];
  let connections: Redis[] = [];
  /** Errors from every instance: one means a claim fell back instead of reaching Redis. */
  let errors: unknown[] = [];
  let t = 0;

  afterEach(async () => {
    const fallbacks = [...errors];
    await Promise.allSettled(open.map((s) => s.close()));
    await Promise.allSettled(connections.map(quitRedis));
    vi.useRealTimers();
    open = [];
    connections = [];
    errors = [];
    t = 0;
    expect(fallbacks).toEqual([]);
  });

  function connection() {
    const redis = createCommandRedis(redisUrl ?? '');
    connections.push(redis);
    return redis;
  }

  /** One gateway instance's slots, with its own Redis connection, maybe still connecting. */
  function connectingInstance(prefix: string, options: Partial<RedisSocketSlotsOptions> = {}) {
    const redis = connection();
    const slots = createRedisSocketSlots(redis, {
      limit: 3,
      prefix,
      now: () => t,
      onError: (error) => errors.push(error),
      ...options,
    });
    open.push(slots);
    return { slots, redis };
  }

  /**
   * An instance whose connection is ready, so no claim waits out the ready timeout
   * under load and falls back (#189).
   */
  async function instance(prefix: string, options: Partial<RedisSocketSlotsOptions> = {}) {
    const made = connectingInstance(prefix, options);
    if (made.redis.status !== 'ready') {
      await new Promise((resolve) => made.redis.once('ready', resolve));
    }
    return made;
  }

  /**
   * Moves the clock to `at` and runs one renew tick, then waits for a reply queued
   * on the same connection behind any RENEW that tick sent.
   */
  async function renewAt(at: number, redis: Redis) {
    t = at;
    vi.advanceTimersByTime(TICK);
    await redis.ping();
  }

  /** Fakes only the renew interval: ioredis's own timeouts stay real. */
  function fakeRenewTicks() {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  }

  it('shares the limit across instances, and a release frees a slot', async () => {
    const prefix = `test-${randomUUID()}`;
    const a = await instance(prefix);
    const b = (await instance(prefix)).slots;

    const [first] = await claims(a.slots, ip, 2);
    expect(await b.claim(ip)).not.toBeNull();
    expect(await b.claim(ip)).toBeNull();
    expect(await a.slots.claim('198.51.100.1')).not.toBeNull();

    first?.();
    first?.();
    await a.redis.ping();
    expect(await claims(b, ip, 2)).toEqual([expect.any(Function), null]);
  });

  it('frees the slots of an instance that died once they expire', async () => {
    fakeRenewTicks();
    const prefix = `test-${randomUUID()}`;
    const survivor = (await instance(prefix)).slots;
    const dying = await instance(prefix, { ttlMs: TTL, renewWithinMs: RENEW_WITHIN });

    expect(await survivor.claim(ip)).not.toBeNull();
    await claims(dying.slots, ip, 2);
    dying.redis.disconnect();
    t = TTL - 1;
    expect(await survivor.claim(ip)).toBeNull();

    t = TTL + 1;
    expect(await claims(survivor, ip, 3)).toEqual([
      expect.any(Function),
      expect.any(Function),
      null,
    ]);
  });

  it('lets the whole key expire, so idle IPs leave nothing behind', async () => {
    const prefix = `test-${randomUUID()}`;
    const { slots, redis } = await instance(prefix, { ttlMs: 5_000 });

    await slots.claim(ip);
    const left = await redis.pttl(`${prefix}:${ip}`);
    expect(left).toBeGreaterThan(0);
    expect(left).toBeLessThanOrEqual(5_000);
  });

  it('renews the slots it holds, so a long-lived socket keeps counting', async () => {
    fakeRenewTicks();
    const prefix = `test-${randomUUID()}`;
    const holder = await instance(prefix, { ttlMs: TTL, renewWithinMs: RENEW_WITHIN });
    const other = (await instance(prefix)).slots;

    await claims(holder.slots, ip, 3);
    for (let at = TICK; at <= 3 * TTL; at += TICK) await renewAt(at, holder.redis);
    expect(await other.claim(ip)).toBeNull();
  });

  it('renews only the slots still held', async () => {
    fakeRenewTicks();
    const prefix = `test-${randomUUID()}`;
    const key = `${prefix}:${ip}`;
    const holder = await instance(prefix, { ttlMs: TTL, renewWithinMs: RENEW_WITHIN });
    const other = await instance(prefix);
    const evals = vi.spyOn(holder.redis, 'eval');

    const [kept, released, dropped] = await claims(holder.slots, ip, 3);
    expect([kept, released, dropped]).toEqual([
      expect.any(Function),
      expect.any(Function),
      expect.any(Function),
    ]);
    // CLAIM's member is its ARGV[4].
    const [keptMember, releasedMember, droppedMember] = evals.mock.calls.map((call) => call[6]);
    released?.();
    // Expired, or removed by another instance, while this one still holds it.
    expect(await other.redis.zrem(key, String(droppedMember))).toBe(1);

    await renewAt(TTL - TICK, holder.redis);
    const renew = evals.mock.calls.at(-1) ?? [];
    expect(renew[1]).toBe(2);
    expect(renew.slice(-2)).toEqual([keptMember, droppedMember]);
    expect(renew).not.toContain(releasedMember);
    expect(await holder.redis.zrange(key, 0, -1, 'WITHSCORES')).toEqual([
      keptMember,
      String(2 * TTL - TICK),
    ]);

    t = TTL + 1;
    expect(await claims(other.slots, ip, 3)).toEqual([
      expect.any(Function),
      expect.any(Function),
      null,
    ]);
  });

  it('waits for a connection that is still being set up instead of falling back', async () => {
    const prefix = `test-${randomUUID()}`;
    const { slots, redis } = connectingInstance(prefix, { readyTimeoutMs: 10_000 });
    expect(redis.status).not.toBe('ready');

    expect(await slots.claim(ip)).not.toBeNull();
    expect(await redis.zcard(`${prefix}:${ip}`)).toBe(1);
  });

  it('never shortens the key expiry set by an instance with a longer TTL', async () => {
    const prefix = `test-${randomUUID()}`;
    const long = await instance(prefix, { ttlMs: 60_000 });
    const short = (await instance(prefix, { ttlMs: 300 })).slots;

    await long.slots.claim(ip);
    await short.claim(ip);
    expect(await long.redis.pttl(`${prefix}:${ip}`)).toBeGreaterThan(50_000);
  });

  it('removes its held slots from Redis on close', async () => {
    const prefix = `test-${randomUUID()}`;
    const { slots, redis } = await instance(prefix);
    await claims(slots, ip, 2);

    await slots.close();
    expect(await redis.zcard(`${prefix}:${ip}`)).toBe(0);
  });
});
