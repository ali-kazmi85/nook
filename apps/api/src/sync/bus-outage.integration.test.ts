import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { createDb, type DbHandle } from '../db/client';
import { createBoardIfAbsent, loadBoardState } from '../db/repository';
import { testDatabaseUrl } from '../db/test-database';
import { addNote, noteTexts } from '../test/board';
import { localRedisUrl } from '../test/redis';
import {
  startRedisInstance,
  type RedisInstance,
  type RedisInstanceOptions,
} from '../test/redis-instance';
import { redisProxy, type TcpProxy } from '../test/tcp-proxy';
import { connect } from '../test/ws';
import { YClient } from '../test/yclient';

const databaseUrl = testDatabaseUrl();
const redisUrl = localRedisUrl();

/**
 * #106 against real Postgres and a real Redis behind a proxy that the test stops
 * and restarts, so every gateway connection to Redis drops and is refused, as in an
 * outage. Each instance is wired like `createGatewayFromEnv`: its own bus, and one
 * command connection for the connection limiter and the socket slots.
 */
/**
 * How long a `vi.waitFor` here waits for the gateways, Postgres and Redis to get where
 * the test expects: well under a second alone, but past `vi.waitFor`'s 1 s default when
 * other test runs share the machine (#205). Each wait ends as soon as its check passes.
 */
const SETTLED = { timeout: 5_000 };
/** The tests' own timeout, past Vitest's 5 s default, with room for those waits. */
const ROOM = { timeout: 30_000 };

describe.skipIf(!databaseUrl || !redisUrl)('gateway through a Redis outage (#106)', ROOM, () => {
  let handle: DbHandle;
  let proxy: TcpProxy;
  let instances: RedisInstance[] = [];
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
    await Promise.all(instances.map((instance) => instance.close()));
    await proxy.close();
    instances = [];
    clients = [];
  });

  async function redisDown() {
    await proxy.stop();
  }

  async function redisUp() {
    await proxy.start();
  }

  async function instance(options: RedisInstanceOptions = {}): Promise<RedisInstance> {
    const started = await startRedisInstance(handle, proxy.url, options);
    instances.push(started);
    return started;
  }

  async function board() {
    const slug = `outage-${randomUUID().slice(0, 8)}`;
    const { board } = await createBoardIfAbsent(handle.db, slug, slug);
    return board;
  }

  async function joined(server: RedisInstance, slug: string) {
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
  async function timedJoin(server: RedisInstance, slug: string): Promise<number> {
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
    await vi.waitFor(async () => expect(await storedTexts(id)).toEqual(all), SETTLED);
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
    await vi.waitFor(async () => expect(await storedTexts(id)).toHaveLength(3), SETTLED);
    expect(noteTexts(b.doc)).not.toContain('a during outage');
    await vi.waitFor(
      () =>
        expect(
          second.events.filter((e) => e.event === 'bus_subscribe_fail').length,
        ).toBeGreaterThan(1),
      SETTLED,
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
