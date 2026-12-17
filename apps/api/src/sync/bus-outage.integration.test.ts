import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { createDb, type DbHandle } from '../db/client';
import { createBoardIfAbsent, loadBoardState } from '../db/repository';
import { testDatabaseUrl } from '../db/test-database';
import {
  createCommandRedis,
  createRateLimiterOn,
  quitRedis,
  WS_CONNECTIONS_PER_IP,
  type RateLimit,
  type RateLimiter,
} from '../rate-limit';
import { addNote, noteTexts } from '../test/board';
import { localRedisUrl } from '../test/redis';
import { redisProxy, type TcpProxy } from '../test/tcp-proxy';
import { connect, serveGateway, type TestServer } from '../test/ws';
import { YClient } from '../test/yclient';
import { createRedisBusFromClients, type Bus } from './bus';
import { createSyncGateway, MAX_SOCKETS_PER_IP } from './gateway';
import { createSocketSlotsOn, type SocketSlots } from './socket-slots';
import { createDbStore } from './store';

const databaseUrl = testDatabaseUrl();
const redisUrl = localRedisUrl();

/**
 * #106 against real Postgres and a real Redis behind a proxy that the test stops
 * and restarts, so every gateway connection to Redis drops and is refused, as in an
 * outage. Each instance is wired like `createGatewayFromEnv`: its own bus, and one
 * command connection for the connection limiter and the socket slots.
 */
describe.skipIf(!databaseUrl || !redisUrl)('gateway through a Redis outage (#106)', () => {
  let handle: DbHandle;
  let proxy: TcpProxy;
  let servers: TestServer[] = [];
  let cleanups: (() => Promise<unknown>)[] = [];
  let clients: YClient[] = [];

  beforeAll(() => {
    handle = createDb(databaseUrl ?? '');
  });

  afterAll(() => handle.close());

  beforeEach(async () => {
    proxy = await redisProxy(redisUrl ?? '');
  });

  afterEach(async () => {
    for (const client of clients) client.destroy();
    await Promise.all(servers.map((server) => server.close()));
    await Promise.all(cleanups.map((cleanup) => cleanup()));
    await proxy.close();
    servers = [];
    cleanups = [];
    clients = [];
  });

  async function redisDown() {
    await proxy.stop();
  }

  async function redisUp() {
    await proxy.start();
  }

  /** A Redis connection like the bus's, reconnecting quickly and quiet about errors. */
  function busConnection(): Redis {
    const redis = new Redis(proxy.url, { maxRetriesPerRequest: 2, retryStrategy: () => 200 });
    redis.on('error', () => undefined);
    return redis;
  }

  interface Instance {
    url: string;
    events: Record<string, unknown>[];
  }

  async function instance(
    options: { rate?: RateLimit; maxSocketsPerIp?: number } = {},
  ): Promise<Instance> {
    const events: Record<string, unknown>[] = [];
    const bus: Bus = createRedisBusFromClients(busConnection(), busConnection());
    const redis = createCommandRedis(proxy.url);
    const connectionLimiter: RateLimiter = createRateLimiterOn(
      redis,
      options.rate ?? WS_CONNECTIONS_PER_IP,
      `ws-${randomUUID()}`,
      (error) => events.push({ event: 'rate_limit_fallback', error }),
    );
    const maxSocketsPerIp = options.maxSocketsPerIp ?? MAX_SOCKETS_PER_IP;
    const socketSlots: SocketSlots | null = createSocketSlotsOn(redis, maxSocketsPerIp, (error) =>
      events.push({ event: 'socket_slots_fallback', error }),
    );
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
    servers.push(server);
    cleanups.push(async () => {
      await Promise.allSettled([bus.close(), connectionLimiter.close(), socketSlots?.close()]);
      await quitRedis(redis);
    });
    return { url: server.url, events };
  }

  async function board() {
    const slug = `outage-${randomUUID().slice(0, 8)}`;
    const { board } = await createBoardIfAbsent(handle.db, slug, slug);
    return board;
  }

  async function joined(server: Instance, slug: string) {
    const c = new YClient();
    clients.push(c);
    await c.connect(`${server.url}/api/sync/${slug}`);
    return c;
  }

  async function storedTexts(boardId: string): Promise<string[]> {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, (await loadBoardState(handle.db, boardId)).update);
    return noteTexts(doc);
  }

  /** Opens a socket and returns how long the upgrade took. */
  async function timedJoin(server: Instance, slug: string): Promise<number> {
    const started = performance.now();
    await joined(server, slug);
    return performance.now() - started;
  }

  it('admits sockets at once while Redis is down, also on an instance started during the outage', async () => {
    const warm = await instance();
    const { slug } = await board();
    await timedJoin(warm, slug);

    await redisDown();
    const other = await board();
    // A new room on a running instance, and another socket in an existing room.
    expect(await timedJoin(warm, other.slug)).toBeLessThan(1_000);
    expect(await timedJoin(warm, slug)).toBeLessThan(1_000);

    const cold = await instance();
    expect(await timedJoin(cold, slug)).toBeLessThan(1_000);
    expect(await timedJoin(cold, other.slug)).toBeLessThan(1_000);
    for (const { events } of [warm, cold]) {
      expect(events).toContainEqual(expect.objectContaining({ event: 'bus_fallback_local' }));
    }
  });

  it('keeps syncing and storing between sockets on one instance while Redis is down', async () => {
    const server = await instance();
    const { id, slug } = await board();
    await redisDown();

    const a = await joined(server, slug);
    const b = await joined(server, slug);
    addNote(a.doc, 'from a');
    addNote(b.doc, 'from b');
    a.awareness.setLocalState({ name: 'Ada' });
    b.awareness.setLocalState({ name: 'Bo' });

    const all = ['from a', 'from b'];
    await a.until(() => noteTexts(a.doc).length === 2);
    await b.until(() => noteTexts(b.doc).length === 2);
    expect(noteTexts(a.doc)).toEqual(all);
    await a.until(() => a.awareness.getStates().get(b.doc.clientID)?.name === 'Bo');
    await b.until(() => b.awareness.getStates().get(a.doc.clientID)?.name === 'Ada');
    await vi.waitFor(async () => expect(await storedTexts(id)).toEqual(all));
  });

  it('resubscribes once Redis is back and converges with the other instance, edits from both sides included', async () => {
    const { id, slug } = await board();
    const first = await instance();
    const second = await instance();
    const a = await joined(first, slug);
    addNote(a.doc, 'before');

    await redisDown();
    // The second instance's room is created during the outage.
    const b = await joined(second, slug);
    await b.until(() => noteTexts(b.doc).includes('before'));
    addNote(a.doc, 'a during outage');
    addNote(b.doc, 'b during outage');
    a.awareness.setLocalState({ name: 'Ada' });
    b.awareness.setLocalState({ name: 'Bo' });
    await vi.waitFor(async () => expect(await storedTexts(id)).toHaveLength(3));
    expect(noteTexts(b.doc)).not.toContain('a during outage');
    await vi.waitFor(() =>
      expect(second.events.filter((e) => e.event === 'bus_subscribe_fail').length).toBeGreaterThan(
        1,
      ),
    );

    await redisUp();

    const all = ['a during outage', 'b during outage', 'before'];
    await a.until(() => noteTexts(a.doc).length === 3, 10_000);
    await b.until(() => noteTexts(b.doc).length === 3, 10_000);
    expect(noteTexts(a.doc)).toEqual(all);
    expect(noteTexts(b.doc)).toEqual(all);
    await a.until(() => a.awareness.getStates().get(b.doc.clientID)?.name === 'Bo', 10_000);
    await b.until(() => b.awareness.getStates().get(a.doc.clientID)?.name === 'Ada', 10_000);
    expect(second.events).toContainEqual(
      expect.objectContaining({ event: 'bus_resubscribed', after_fallback: true }),
    );
    expect(first.events).toContainEqual(expect.objectContaining({ event: 'bus_resubscribed' }));
    expect([...a.closes, ...b.closes]).toEqual([]);

    // Over the bus again, both ways.
    addNote(b.doc, 'after from b');
    addNote(a.doc, 'after from a');
    await a.until(() => noteTexts(a.doc).includes('after from b'));
    await b.until(() => noteTexts(b.doc).includes('after from a'));
  }, 30_000);

  it('keeps the per-IP socket cap and the connection rate limit while Redis is down', async () => {
    const capped = await instance({ maxSocketsPerIp: 2 });
    const limited = await instance({ rate: { limit: 2, windowMs: 60_000 } });
    const { slug } = await board();
    await redisDown();

    await joined(capped, slug);
    await joined(capped, slug);
    await expect(connect(`${capped.url}/api/sync/${slug}`)).rejects.toThrow('429');
    expect(capped.events).toContainEqual(
      expect.objectContaining({ event: 'ws_concurrent_limited', scope: 'instance' }),
    );
    expect(capped.events).toContainEqual(
      expect.objectContaining({ event: 'socket_slots_fallback' }),
    );

    await joined(limited, slug);
    await joined(limited, slug);
    await expect(connect(`${limited.url}/api/sync/${slug}`)).rejects.toThrow('429');
    expect(limited.events).toContainEqual(
      expect.objectContaining({ event: 'ws_connection_rate_limited' }),
    );
    expect(limited.events).toContainEqual(
      expect.objectContaining({ event: 'rate_limit_fallback' }),
    );
  });
});
