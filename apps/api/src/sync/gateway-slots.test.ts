import { randomUUID } from 'node:crypto';
import net from 'node:net';
import { Redis } from 'ioredis';
import { afterEach, describe, expect, it } from 'vitest';
import { MemoryStore } from '../test/memory-store';
import { localRedisUrl } from '../test/redis';
import { sharedSlots } from '../test/socket-slots';
import { connect, serveGateway, settle, type TestServer } from '../test/ws';
import { createMemoryBus } from './bus';
import { createSyncGateway, type GatewayOptions } from './gateway';
import { createRedisSocketSlots, type SocketSlots } from './socket-slots';

const redisUrl = localRedisUrl();
const IP = '127.0.0.1';

/** Starts an upgrade on a plain TCP socket, so the test can drop it mid-admission. */
function rawUpgrade(url: string, path: string): Promise<net.Socket> {
  const { port } = new URL(url);
  return new Promise((resolve) => {
    const socket = net.connect(Number(port), IP, () => {
      socket.write(
        `GET ${path} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
          'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n',
      );
      resolve(socket);
    });
    socket.on('error', () => undefined);
  });
}

/** The cross-instance cap on open sockets per IP (#53), through real gateways. */
describe('gateway: open sockets per IP across instances', () => {
  let servers: TestServer[] = [];
  let slots: SocketSlots[] = [];

  afterEach(async () => {
    await Promise.all(servers.map((server) => server.close()));
    await Promise.all(slots.map((s) => s.close()));
    servers = [];
    slots = [];
  });

  async function instance(options: Partial<GatewayOptions>) {
    const store = new MemoryStore();
    store.addBoard('room');
    const gateway = createSyncGateway({
      bus: createMemoryBus(),
      store,
      log: () => undefined,
      ...options,
    });
    const server = await serveGateway(gateway);
    servers.push(server);
    return server;
  }

  it('refuses a socket once the IP holds the limit on all instances together', async () => {
    const shared = sharedSlots(2);
    const events: Record<string, unknown>[] = [];
    const a = await instance({ socketSlots: shared, log: (e) => events.push(e) });
    const b = await instance({ socketSlots: shared });

    const first = await connect(`${a.url}/api/sync/room`);
    await connect(`${b.url}/api/sync/room`);
    await expect(connect(`${a.url}/api/sync/room`)).rejects.toThrow('429');
    expect(events).toContainEqual(
      expect.objectContaining({ event: 'ws_concurrent_limited', scope: 'all_instances' }),
    );

    first.ws.close();
    await first.closed;
    await settle();
    expect(shared.held(IP)).toBe(1);
    await expect(connect(`${b.url}/api/sync/room`)).resolves.toBeDefined();
  });

  it('gives the slot back when the upgrade is refused after claiming it', async () => {
    const shared = sharedSlots(2);
    const server = await instance({ socketSlots: shared });

    await expect(connect(`${server.url}/api/sync/missing`)).rejects.toThrow('404');
    await settle();
    expect(shared.held(IP)).toBe(0);
  });

  it('gives the slot back when the socket closes while the claim is in flight', async () => {
    const shared = sharedSlots(2);
    const server = await instance({ socketSlots: shared });
    const resume = shared.pause();

    const socket = await rawUpgrade(server.url, '/api/sync/room');
    await settle(20);
    socket.resetAndDestroy();
    await settle(20);
    resume();
    await settle(50);
    expect(shared.held(IP)).toBe(0);
  });

  it('keeps the per-instance cap while Redis is unreachable', async () => {
    const errors: unknown[] = [];
    const unreachable = createRedisSocketSlots(
      new Redis('redis://127.0.0.1:1', {
        enableOfflineQueue: false,
        maxRetriesPerRequest: 0,
        lazyConnect: true,
      }).on('error', () => undefined),
      { limit: 2, prefix: `test-${randomUUID()}`, onError: (e) => errors.push(e) },
    );
    slots.push(unreachable);
    const server = await instance({ socketSlots: unreachable, maxSocketsPerIp: 2 });
    const url = `${server.url}/api/sync/room`;

    await connect(url);
    await connect(url);
    await expect(connect(url)).rejects.toThrow('429');
    expect(errors.length).toBeGreaterThan(0);
  });

  describe.skipIf(!redisUrl)('with slots in Redis (local REDIS_URL)', () => {
    function redisSlots(prefix: string, limit: number) {
      const s = createRedisSocketSlots(new Redis(redisUrl ?? ''), { limit, prefix });
      slots.push(s);
      return s;
    }

    it('caps an IP across instances that each have their own Redis connection', async () => {
      const prefix = `test-${randomUUID()}`;
      const a = await instance({ socketSlots: redisSlots(prefix, 2) });
      const b = await instance({ socketSlots: redisSlots(prefix, 2) });

      const first = await connect(`${a.url}/api/sync/room`);
      await connect(`${b.url}/api/sync/room`);
      await expect(connect(`${b.url}/api/sync/room`)).rejects.toThrow('429');

      first.ws.close();
      await first.closed;
      await settle(100);
      await expect(connect(`${a.url}/api/sync/room`)).resolves.toBeDefined();
    });
  });
});
