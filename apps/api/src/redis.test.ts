import { once } from 'node:events';
import type { Redis } from 'ioredis';
import { afterEach, describe, expect, it } from 'vitest';
import { createCommandRedis, quitRedis } from './rate-limit';
import {
  isCommandTimeout,
  REDIS_COMMAND_TIMEOUT_MS,
  REDIS_SOCKET_TIMEOUT_MS,
  REDIS_TIMEOUTS,
} from './redis';
import { createBusRedis } from './sync/bus';
import { localRedisUrl } from './test/redis';
import { redisProxy, type TcpProxy } from './test/tcp-proxy';

const redisUrl = localRedisUrl();

describe('Redis connection timeouts (#128)', () => {
  it('applies to the command connection and both bus connections', async () => {
    for (const redis of [
      createCommandRedis('redis://127.0.0.1:1'),
      createBusRedis('redis://127.0.0.1:1', () => undefined),
    ]) {
      redis.on('error', () => undefined);
      expect(redis.options).toMatchObject(REDIS_TIMEOUTS);
      redis.disconnect();
    }
    expect(REDIS_COMMAND_TIMEOUT_MS).toBeLessThan(REDIS_SOCKET_TIMEOUT_MS);
  });

  it('leaves resubscribing after a reconnect to the bus itself (#116)', () => {
    const redis = createBusRedis('redis://127.0.0.1:1', () => undefined);
    expect(redis.options.autoResubscribe).toBe(false);
    redis.disconnect();
  });

  it('tells a command timeout from other errors', () => {
    expect(isCommandTimeout(new Error('Command timed out'))).toBe(true);
    expect(isCommandTimeout(new Error('Connection is closed.'))).toBe(false);
    expect(isCommandTimeout('Command timed out')).toBe(false);
  });
});

describe.skipIf(!redisUrl)('a command connection while Redis is frozen (#128)', () => {
  let proxy: TcpProxy;
  let redis: Redis;

  afterEach(async () => {
    proxy.thaw();
    await quitRedis(redis);
    await proxy.close();
  });

  async function frozenConnection() {
    proxy = await redisProxy(redisUrl ?? '');
    redis = createCommandRedis(proxy.url);
    await once(redis, 'ready');
    proxy.freeze();
  }

  it('fails a command after the command timeout, with an error isCommandTimeout recognises', async () => {
    await frozenConnection();
    const started = performance.now();
    const error: unknown = await redis.get('k').catch((e: unknown) => e);
    const elapsed = performance.now() - started;
    expect(isCommandTimeout(error)).toBe(true);
    expect(elapsed).toBeGreaterThanOrEqual(REDIS_COMMAND_TIMEOUT_MS - 5);
    expect(elapsed).toBeLessThan(REDIS_COMMAND_TIMEOUT_MS + 200);
  });

  it('quits within a second, without rejecting', async () => {
    await frozenConnection();
    const started = performance.now();
    await quitRedis(redis);
    expect(redis.status).toBe('end');
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});
