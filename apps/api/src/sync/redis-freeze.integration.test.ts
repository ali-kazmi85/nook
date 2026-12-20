import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { createDb, type DbHandle } from '../db/client';
import { createBoardIfAbsent, loadBoardState } from '../db/repository';
import { testDatabaseUrl } from '../db/test-database';
import { REDIS_SOCKET_TIMEOUT_MS } from '../redis';
import { createCommandRedis, quitRedis } from '../rate-limit';
import { addNote, noteTexts } from '../test/board';
import { localRedisUrl } from '../test/redis';
import {
  startRedisInstance,
  type RedisInstance,
  type RedisInstanceOptions,
} from '../test/redis-instance';
import { redisProxy, type TcpProxy } from '../test/tcp-proxy';
import { connect } from '../test/ws';
import { createBusRedis, createRedisBusFromClients } from './bus';
import { boardChannel } from './room';
import { createRedisSocketSlots } from './socket-slots';
import { YClient } from '../test/yclient';

const databaseUrl = testDatabaseUrl();
const redisUrl = localRedisUrl();

/**
 * How long a step on one instance may take while Redis stays frozen. The freeze lasts
 * until the test ends, so a step that waited on Redis would never finish: the bound only
 * needs room for Postgres and the event loop on a machine shared with other test runs
 * (#205), where a 1 s one (and `vi.waitFor`'s default) didn't always do.
 */
const LOCAL_STEP_MS = 5_000;

/** Event names a Redis fallback logs. */
const FALLBACKS = ['rate_limit_fallback', 'socket_slots_fallback', 'bus_subscribe_fail'];

/**
 * #128 against real Postgres and a real Redis behind a proxy that freezes: every
 * connection stays open and reports ready, but no bytes flow either way, as in a
 * silent partition. Instances are warm (their Redis connections were ready before the
 * freeze), which is where commands used to hang with no timeout.
 */
describe.skipIf(!databaseUrl || !redisUrl)('gateway while Redis is frozen (#128)', () => {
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
    proxy.thaw();
    await Promise.all(instances.map((instance) => instance.close()));
    await proxy.close();
    instances = [];
    clients = [];
  });

  /** An instance whose Redis connections are all ready, and that has served a socket. */
  async function warmInstance(options: RedisInstanceOptions = {}): Promise<RedisInstance> {
    const started = await startRedisInstance(handle, proxy.url, options);
    instances.push(started);
    await started.connected();
    await joined(started, (await board()).slug);
    expect(fallbacks(started)).toEqual([]);
    return started;
  }

  function fallbacks(instance: RedisInstance) {
    return instance.events.filter((e) => FALLBACKS.includes(String(e.event)));
  }

  async function board() {
    const slug = `freeze-${randomUUID().slice(0, 8)}`;
    const { board } = await createBoardIfAbsent(handle.db, slug, slug);
    return board;
  }

  async function joined(instance: RedisInstance, slug: string) {
    const c = new YClient();
    clients.push(c);
    await c.connect(`${instance.url}/api/sync/${slug}`);
    return c;
  }

  /**
   * Opens a socket and returns how long the upgrade took, or Infinity if it was still
   * pending after 2 s (it used to hang for as long as the freeze lasted).
   */
  async function timedJoin(instance: RedisInstance, slug: string): Promise<number> {
    const started = performance.now();
    const done = joined(instance, slug).then(() => performance.now() - started);
    return Promise.race([done, sleep(2_000).then(() => Infinity)]);
  }

  async function storedTexts(boardId: string): Promise<string[]> {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, (await loadBoardState(handle.db, boardId)).update);
    return noteTexts(doc);
  }

  it('admits sockets within 1 s on a warm instance, also once the freeze outlasts the socket timeout', async () => {
    const warm = await warmInstance();
    const existing = await board();
    await joined(warm, existing.slug);

    proxy.freeze();
    // A socket in a room the instance already has, and the first one of a new room.
    expect(await timedJoin(warm, existing.slug)).toBeLessThan(1_000);
    expect(await timedJoin(warm, (await board()).slug)).toBeLessThan(1_000);
    for (const event of ['rate_limit_fallback', 'socket_slots_fallback', 'bus_fallback_local']) {
      expect(warm.events).toContainEqual(expect.objectContaining({ event }));
    }

    // By now the connections that had commands waiting were dropped and keep reconnecting.
    await sleep(REDIS_SOCKET_TIMEOUT_MS + 500);
    expect(await timedJoin(warm, existing.slug)).toBeLessThan(1_000);
    expect(await timedJoin(warm, (await board()).slug)).toBeLessThan(1_000);
  }, 20_000);

  it('keeps the per-IP socket cap and the connection rate limit while Redis is frozen', async () => {
    const capped = await warmInstance({ maxSocketsPerIp: 3 });
    const limited = await warmInstance({ rate: { limit: 3, windowMs: 60_000 } });
    const { slug } = await board();
    proxy.freeze();

    // One socket each is already open (warming up).
    await joined(capped, slug);
    await joined(capped, slug);
    await expect(connect(`${capped.url}/api/sync/${slug}`)).rejects.toThrow('429');
    expect(capped.events).toContainEqual(
      expect.objectContaining({ event: 'ws_concurrent_limited', scope: 'instance' }),
    );
    expect(capped.events).toContainEqual(
      expect.objectContaining({ event: 'socket_slots_fallback' }),
    );

    // The warm-up spent one hit in Redis; the in-process fallback counts from zero.
    await joined(limited, slug);
    await joined(limited, slug);
    await joined(limited, slug);
    await expect(connect(`${limited.url}/api/sync/${slug}`)).rejects.toThrow('429');
    expect(limited.events).toContainEqual(
      expect.objectContaining({ event: 'ws_connection_rate_limited' }),
    );
    expect(limited.events).toContainEqual(
      expect.objectContaining({ event: 'rate_limit_fallback' }),
    );
  }, 20_000);

  it('keeps syncing and storing on one instance while PUBLISHes time out', async () => {
    const { id, slug } = await board();
    const first = await warmInstance();
    const second = await warmInstance();
    // A peer on another instance, so the first one publishes everything (#36).
    const c = await joined(second, slug);
    const a = await joined(first, slug);
    const b = await joined(first, slug);

    proxy.freeze();
    addNote(a.doc, 'from a');
    a.awareness.setLocalState({ name: 'Ada' });
    await b.until(() => noteTexts(b.doc).includes('from a'), LOCAL_STEP_MS);
    await b.until(() => b.awareness.getStates().get(a.doc.clientID)?.name === 'Ada', LOCAL_STEP_MS);
    await vi.waitFor(async () => expect(await storedTexts(id)).toEqual(['from a']), {
      timeout: LOCAL_STEP_MS,
    });
    await vi.waitFor(
      () =>
        expect(first.events).toContainEqual(expect.objectContaining({ event: 'bus_publish_fail' })),
      { timeout: LOCAL_STEP_MS },
    );
    expect(noteTexts(c.doc)).toEqual([]);
  }, 20_000);

  it('converges across instances once the frozen connections carry traffic again', async () => {
    const { id, slug } = await board();
    const first = await warmInstance();
    const second = await warmInstance();
    const a = await joined(first, slug);
    addNote(a.doc, 'before');

    proxy.freeze();
    // The second instance's room for the board starts during the freeze.
    const b = await joined(second, slug);
    await b.until(() => noteTexts(b.doc).includes('before'));
    addNote(a.doc, 'a during freeze');
    addNote(b.doc, 'b during freeze');
    a.awareness.setLocalState({ name: 'Ada' });
    b.awareness.setLocalState({ name: 'Bo' });
    await vi.waitFor(async () => expect(await storedTexts(id)).toHaveLength(3), {
      timeout: LOCAL_STEP_MS,
    });
    expect(second.events).toContainEqual(expect.objectContaining({ event: 'bus_fallback_local' }));
    expect(noteTexts(b.doc)).not.toContain('a during freeze');

    proxy.thaw();

    const all = ['a during freeze', 'b during freeze', 'before'];
    await a.until(() => noteTexts(a.doc).length === 3, 10_000);
    await b.until(() => noteTexts(b.doc).length === 3, 10_000);
    expect(noteTexts(a.doc)).toEqual(all);
    expect(noteTexts(b.doc)).toEqual(all);
    await a.until(() => a.awareness.getStates().get(b.doc.clientID)?.name === 'Bo', 10_000);
    await b.until(() => b.awareness.getStates().get(a.doc.clientID)?.name === 'Ada', 10_000);
    expect(second.events).toContainEqual(
      expect.objectContaining({ event: 'bus_resubscribed', after_fallback: true }),
    );
    expect([...a.closes, ...b.closes]).toEqual([]);
  }, 30_000);

  it('goes back to Redis once traffic flows, even when the frozen connections stay half-open', async () => {
    const warm = await warmInstance();
    // Talks to Redis directly: only the warm instance's connections go half-open.
    const other = await startRedisInstance(handle, redisUrl ?? '');
    instances.push(other);
    const { slug } = await board();
    const a = await joined(other, slug);

    proxy.freeze();
    const b = await joined(warm, slug);
    expect(fallbacks(warm).length).toBeGreaterThan(0);
    // Long enough for the connections with commands waiting to be dropped.
    await sleep(REDIS_SOCKET_TIMEOUT_MS + 500);
    proxy.thaw({ halfOpen: true });

    // The room that fell back subscribes on a new connection.
    await vi.waitFor(
      () =>
        expect(warm.events).toContainEqual(
          expect.objectContaining({ event: 'bus_resubscribed', after_fallback: true }),
        ),
      { timeout: 10_000 },
    );
    // Its idle publisher was stranded too, and is replaced once a PUBLISH waits on it.
    let sent = 0;
    await vi.waitFor(
      () => {
        addNote(b.doc, `after ${++sent}`);
        expect(noteTexts(a.doc).some((text) => text.startsWith('after'))).toBe(true);
      },
      { timeout: 10_000, interval: 500 },
    );

    // Hits and claims go to Redis again: an upgrade logs no new fallback.
    await vi.waitFor(
      async () => {
        const before = fallbacks(warm).length;
        await joined(warm, (await board()).slug);
        expect(fallbacks(warm).length).toBe(before);
      },
      { timeout: 10_000, interval: 500 },
    );
  }, 40_000);

  /** Members left in a slot key, and subscribers left on a channel, in the real Redis. */
  async function leftInRedis(key: string, channel: string): Promise<[number, number]> {
    const direct = createCommandRedis(redisUrl ?? '');
    try {
      await once(direct, 'ready');
      const [, subscribers] = (await direct.call('PUBSUB', 'NUMSUB', channel)) as [string, number];
      return [await direct.zcard(key), subscribers];
    } finally {
      await quitRedis(direct);
    }
  }

  it('leaves no slot and no subscription behind from a claim and a SUBSCRIBE that timed out', async () => {
    const warm = await warmInstance();
    for (const client of clients.splice(0)) client.destroy();
    const { id, slug } = await board();

    proxy.freeze();
    // The room falls back and closes again while Redis is still frozen.
    (await joined(warm, slug)).destroy();
    await sleep(500);
    proxy.thaw();

    const key = `${warm.slotPrefix}:127.0.0.1`;
    await vi.waitFor(async () => expect(await leftInRedis(key, boardChannel(id))).toEqual([0, 0]), {
      timeout: 5_000,
      interval: 200,
    });
  }, 20_000);

  it('also leaves nothing behind when the connection drops before the commands time out', async () => {
    const commands = createCommandRedis(proxy.url);
    const prefix = `ws-open-${randomUUID()}`;
    const slots = createRedisSocketSlots(commands, { limit: 16, prefix });
    const subscriber = createBusRedis(proxy.url, () => undefined);
    const bus = createRedisBusFromClients(
      createBusRedis(proxy.url, () => undefined),
      subscriber,
    );
    const channel = `board:${randomUUID()}`;
    try {
      await Promise.all([once(commands, 'ready'), once(subscriber, 'ready')]);
      await bus.subscribe('board:warm', () => undefined);

      proxy.freeze();
      // A command waiting from the start of the freeze starts each socket timer, so the
      // connections drop while the claim's EVAL and the SUBSCRIBE still wait for replies.
      void commands.get('k').catch(() => undefined);
      void subscriber.ping().catch(() => undefined);
      await sleep(REDIS_SOCKET_TIMEOUT_MS - 150);
      const claimed = slots.claim('ip');
      await expect(bus.subscribe(channel, () => undefined)).rejects.toThrow();
      await claimed;
      // Reconnect attempts fail meanwhile, and flush the subscriber's offline queue.
      await sleep(2_000);
      proxy.thaw();

      await vi.waitFor(
        async () => expect(await leftInRedis(`${prefix}:ip`, channel)).toEqual([0, 0]),
        { timeout: 8_000, interval: 200 },
      );
    } finally {
      await slots.close();
      await bus.close();
      await quitRedis(commands);
    }
  }, 20_000);

  it('closes a warm instance within 2 s while Redis is frozen', async () => {
    const warm = await warmInstance();
    await joined(warm, (await board()).slug);
    proxy.freeze();
    await joined(warm, (await board()).slug);

    for (const client of clients) client.destroy();
    const started = performance.now();
    const closed = warm.close().then(() => performance.now() - started);
    expect(await Promise.race([closed, sleep(5_000).then(() => Infinity)])).toBeLessThan(2_000);
  }, 20_000);
});
