import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { afterEach, describe, expect, it } from 'vitest';
import { MemoryStore } from '../test/memory-store';
import { localRedisUrl } from '../test/redis';
import { sharedSlots } from '../test/socket-slots';
import { connect, serveGateway, type TestServer } from '../test/ws';
import { createMemoryRateLimiter, quitRedis } from '../rate-limit';
import { createMemoryBus } from './bus';
import { createSyncGateway, type GatewayOptions } from './gateway';
import { createRedisSocketSlots, type SocketSlots } from './socket-slots';

const redisUrl = localRedisUrl();

/** Two addresses in one /64, another address in it, and one in the next /64. */
const SAME_64 = ['2001:db8::1', '2001:0DB8:0:0:ffff:ffff:ffff:2', '2001:db8::abcd'] as const;
const OTHER_64 = '2001:db8:0:1::1';
const KEY = '2001:db8:0:0::/64';

/** Every per-IP gateway limit counts an IPv6 /64 as one client (#56). */
describe('gateway limits for IPv6 clients', () => {
  let servers: TestServer[] = [];
  let slots: SocketSlots[] = [];
  let connections: Redis[] = [];

  afterEach(async () => {
    await Promise.all(servers.map((server) => server.close()));
    await Promise.all(slots.map((s) => s.close()));
    await Promise.all(connections.map(quitRedis));
    servers = [];
    slots = [];
    connections = [];
  });

  /** A gateway behind a trusted proxy, as on Vercel, so the test picks the client address. */
  async function instance(options: Partial<GatewayOptions>) {
    const store = new MemoryStore();
    store.addBoard('room');
    const gateway = createSyncGateway({
      bus: createMemoryBus(),
      store,
      trustProxy: true,
      log: () => undefined,
      ...options,
    });
    const server = await serveGateway(gateway);
    servers.push(server);
    return (ip: string) => connect(`${server.url}/api/sync/room`, { 'x-forwarded-for': ip });
  }

  it('shares the connection rate limit within a /64, not across /64s', async () => {
    const join = await instance({
      connectionLimiter: createMemoryRateLimiter({ limit: 2, windowMs: 60_000 }),
    });

    await join(SAME_64[0]);
    await join(SAME_64[1]);
    await expect(join(SAME_64[2])).rejects.toThrow('429');
    await expect(join(OTHER_64)).resolves.toBeDefined();
  });

  it('shares the per-instance open-socket cap within a /64, not across /64s', async () => {
    const join = await instance({ maxSocketsPerIp: 2 });

    await join(SAME_64[0]);
    await join(SAME_64[1]);
    await expect(join(SAME_64[2])).rejects.toThrow('429');
    await expect(join(OTHER_64)).resolves.toBeDefined();
  });

  it('shares the cross-instance socket slots within a /64, not across /64s', async () => {
    const shared = sharedSlots(2);
    const a = await instance({ socketSlots: shared });
    const b = await instance({ socketSlots: shared });

    await a(SAME_64[0]);
    await b(SAME_64[1]);
    await expect(a(SAME_64[2])).rejects.toThrow('429');
    await expect(b(OTHER_64)).resolves.toBeDefined();
    expect(shared.held(KEY)).toBe(2);
  });

  describe.skipIf(!redisUrl)('with slots in Redis (local REDIS_URL)', () => {
    function connection() {
      const redis = new Redis(redisUrl ?? '', {
        enableOfflineQueue: false,
        maxRetriesPerRequest: 0,
      }).on('error', () => undefined);
      connections.push(redis);
      return redis;
    }

    it('shares one Redis slot set per /64 across instances, not across /64s', async () => {
      const prefix = `test-${randomUUID()}`;
      const redisSlots = () => {
        const s = createRedisSocketSlots(connection(), { limit: 2, prefix });
        slots.push(s);
        return s;
      };
      const a = await instance({ socketSlots: redisSlots() });
      const b = await instance({ socketSlots: redisSlots() });

      await a(SAME_64[0]);
      await b(SAME_64[1]);
      await expect(a(SAME_64[2])).rejects.toThrow('429');
      await expect(b(OTHER_64)).resolves.toBeDefined();
      const redis = new Redis(redisUrl ?? '');
      connections.push(redis);
      expect(await redis.zcard(`${prefix}:${KEY}`)).toBe(2);
      expect(await redis.zcard(`${prefix}:2001:db8:0:1::/64`)).toBe(1);
    });
  });
});
