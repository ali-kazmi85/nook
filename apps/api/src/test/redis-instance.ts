import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { Redis } from 'ioredis';
import type { DbHandle } from '../db/client';
import {
  createCommandRedis,
  createRateLimiterOn,
  quitRedis,
  WS_CONNECTIONS_PER_IP,
  type RateLimit,
} from '../rate-limit';
import { createBusRedis, createRedisBusFromClients } from '../sync/bus';
import { createSyncGateway, MAX_SOCKETS_PER_IP } from '../sync/gateway';
import { createRedisSocketSlots } from '../sync/socket-slots';
import { createDbStore } from '../sync/store';
import { serveGateway } from './ws';

export interface RedisInstance {
  url: string;
  events: Record<string, unknown>[];
  /** Prefix of its socket-slot keys in Redis (`<prefix>:<ip>`). */
  slotPrefix: string;
  /** Resolves once all three Redis connections are ready. */
  connected(): Promise<void>;
  /** Closes everything the instance holds, in `createGatewayFromEnv`'s order. */
  close(): Promise<void>;
}

export interface RedisInstanceOptions {
  rate?: RateLimit;
  maxSocketsPerIp?: number;
}

/** A bus connection as in production, quiet about errors. */
function busConnection(redisUrl: string): Redis {
  const redis = createBusRedis(redisUrl);
  redis.on('error', () => undefined);
  return redis;
}

/**
 * A gateway instance on real Postgres and the Redis at `redisUrl`, wired like
 * `createGatewayFromEnv`: its own bus, and one command connection for the connection
 * limiter and the socket slots. Every log event, fallbacks included, lands in `events`.
 */
export async function startRedisInstance(
  handle: DbHandle,
  redisUrl: string,
  options: RedisInstanceOptions = {},
): Promise<RedisInstance> {
  const events: Record<string, unknown>[] = [];
  const publisher = busConnection(redisUrl);
  const subscriber = busConnection(redisUrl);
  const bus = createRedisBusFromClients(publisher, subscriber);
  const redis = createCommandRedis(redisUrl);
  const connectionLimiter = createRateLimiterOn(
    redis,
    options.rate ?? WS_CONNECTIONS_PER_IP,
    `ws-${randomUUID()}`,
    (error) => events.push({ event: 'rate_limit_fallback', error }),
  );
  const maxSocketsPerIp = options.maxSocketsPerIp ?? MAX_SOCKETS_PER_IP;
  // Its own key prefix, so slots other tests left in Redis don't count against it.
  const slotPrefix = `ws-open-${randomUUID()}`;
  const socketSlots = createRedisSocketSlots(redis, {
    limit: maxSocketsPerIp,
    prefix: slotPrefix,
    onError: (error) => events.push({ event: 'socket_slots_fallback', error }),
  });
  const gateway = createSyncGateway({
    bus,
    store: createDbStore(handle.db),
    connectionLimiter,
    socketSlots,
    maxSocketsPerIp,
    log: (event) => events.push(event),
    busRetry: { initialMs: 100, maxMs: 400 },
  });
  const server = await serveGateway(gateway);
  let closing: Promise<void> | null = null;
  return {
    url: server.url,
    events,
    slotPrefix,
    async connected() {
      await Promise.all(
        [publisher, subscriber, redis].map((r) =>
          r.status === 'ready' ? undefined : once(r, 'ready'),
        ),
      );
    },
    close() {
      closing ??= (async () => {
        await server.close();
        await Promise.allSettled([bus.close(), connectionLimiter.close(), socketSlots.close()]);
        await quitRedis(redis);
      })();
      return closing;
    },
  };
}
