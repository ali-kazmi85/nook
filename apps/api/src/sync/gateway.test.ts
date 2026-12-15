import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { localRedisUrl } from '../test/redis';
import { connect, serveGateway, settle, type TestServer } from '../test/ws';
import { createMemoryBus, createRedisBus, type Bus } from './bus';
import {
  createSyncGateway,
  parseSyncRoom,
  ROTATE_CLOSE_CODE,
  SLOW_CONSUMER_CLOSE_CODE,
  type GatewayOptions,
} from './gateway';

const redisUrl = localRedisUrl();
const quiet = () => undefined;

describe('parseSyncRoom', () => {
  it('accepts normalized board slugs', () => {
    expect(parseSyncRoom('/api/sync/design-sync')).toBe('design-sync');
    expect(parseSyncRoom('/api/sync/caf%C3%A9-2')).toBe('café-2');
    expect(parseSyncRoom('/api/sync/room/')).toBe('room');
    expect(parseSyncRoom(`/api/sync/${encodeURIComponent('हिन्दी-टीम')}`)).toBe('हिन्दी-टीम');
  });

  it('rejects anything that is not already a normalized board slug', () => {
    for (const url of [
      undefined,
      '/api/sync/',
      '/api/sync/Has Space',
      '/api/sync/-lead',
      '/api/sync/a--b',
      '/api/sync/a/b',
      '/api/sync/%E0%A4%A',
      `/api/sync/${'a'.repeat(61)}`,
      '/api/sync/Design',
      '/api/sync/%EF%BD%84esign',
      '/api/sync/i%CC%87stanbul',
      '/api/sync/design%EF%B8%8Fsync',
      '/api/health',
    ]) {
      expect(parseSyncRoom(url), url).toBeNull();
    }
  });
});

describe('sync gateway', () => {
  let servers: TestServer[] = [];
  let buses: Bus[] = [];

  afterEach(async () => {
    await Promise.all(servers.map((server) => server.close()));
    await Promise.all(buses.map((bus) => bus.close()));
    servers = [];
    buses = [];
  });

  async function instance(bus: Bus, options: Partial<GatewayOptions> = {}) {
    const server = await serveGateway(createSyncGateway({ bus, log: quiet, ...options }));
    servers.push(server);
    return server.url;
  }

  it('relays a message to every other socket in the room, not back to the sender', async () => {
    const url = await instance(createMemoryBus());
    const [a, b, c] = await Promise.all([1, 2, 3].map(() => connect(`${url}/api/sync/room`)));

    a?.ws.send('hello');

    expect(await b?.waitFor(1)).toEqual(['hello']);
    expect(await c?.waitFor(1)).toEqual(['hello']);
    await settle();
    expect(a?.received).toEqual([]);
  });

  it('keeps rooms isolated', async () => {
    const url = await instance(createMemoryBus());
    const a = await connect(`${url}/api/sync/one`);
    const b = await connect(`${url}/api/sync/two`);
    const a2 = await connect(`${url}/api/sync/one`);

    a.ws.send('only-one');

    expect(await a2.waitFor(1)).toEqual(['only-one']);
    await settle();
    expect(b.received).toEqual([]);
  });

  it('fans out across instances that share a bus, exactly once', async () => {
    const bus = createMemoryBus();
    const first = await instance(bus);
    const second = await instance(bus);
    const a = await connect(`${first}/api/sync/room`);
    const b = await connect(`${second}/api/sync/room`);
    const b2 = await connect(`${second}/api/sync/room`);

    expect(a.instance).not.toBe(b.instance);

    a.ws.send('from-a');
    b.ws.send('from-b');

    expect(await a.waitFor(1)).toEqual(['from-b']);
    expect(await b.waitFor(1)).toEqual(['from-a']);
    expect((await b2.waitFor(2)).sort()).toEqual(['from-a', 'from-b']);
    await settle();
    expect(a.received).toHaveLength(1);
    expect(b.received).toHaveLength(1);
    expect(b2.received).toHaveLength(2);
  });

  it.skipIf(!redisUrl)('fans out across instances through Redis (local REDIS_URL)', async () => {
    const busA = createRedisBus(redisUrl ?? '');
    const busB = createRedisBus(redisUrl ?? '');
    buses.push(busA, busB);
    const room = `/api/sync/redis-${Date.now()}`;
    const a = await connect(`${await instance(busA)}${room}`);
    const b = await connect(`${await instance(busB)}${room}`);

    a.ws.send(Buffer.from([1, 2, 3]));

    await b.waitFor(1);
    expect(b.ws.readyState).toBe(WebSocket.OPEN);
    await settle();
    expect(a.received).toEqual([]);
  });

  it('closes with 4000 rotate after the rotation interval', async () => {
    const url = await instance(createMemoryBus(), { rotateAfterMs: 30 });
    const client = await connect(`${url}/api/sync/room`);

    expect(await client.closed).toEqual({ code: ROTATE_CLOSE_CODE, reason: 'rotate' });
  });

  it('closes with 1009 when a message exceeds the size limit', async () => {
    const url = await instance(createMemoryBus(), { maxMessageBytes: 16 });
    const client = await connect(`${url}/api/sync/room`);
    const peer = await connect(`${url}/api/sync/room`);

    client.ws.send(Buffer.alloc(17));

    expect((await client.closed).code).toBe(1009);
    await settle();
    expect(peer.received).toEqual([]);
  });

  it('drops a receiver that stops draining its buffer, without affecting the room', async () => {
    const events: Record<string, unknown>[] = [];
    const url = await instance(createMemoryBus(), {
      maxBufferedBytes: 1024 * 1024,
      log: (event) => events.push(event),
    });
    const sender = await connect(`${url}/api/sync/room`);
    const fast = await connect(`${url}/api/sync/room`);
    const slow = await connect(`${url}/api/sync/room`);
    const slowSocket = (slow.ws as unknown as { _socket: { pause(): void; resume(): void } })
      ._socket;
    slowSocket.pause();

    const frame = Buffer.alloc(256 * 1024);
    const frames = 64;
    // Paced, so the fast receiver drains between frames while the slow one piles up.
    for (let i = 1; i <= frames; i += 1) {
      sender.ws.send(frame);
      await fast.waitFor(i);
    }
    await vi.waitFor(() =>
      expect(events.some((event) => event.event === 'ws_slow_consumer')).toBe(true),
    );
    slowSocket.resume();
    expect((await slow.closed).code).toBe(SLOW_CONSUMER_CLOSE_CODE);
    expect(sender.ws.readyState).toBe(WebSocket.OPEN);
    expect(fast.ws.readyState).toBe(WebSocket.OPEN);
  });

  it('rejects an invalid room with 400 and other paths without upgrading', async () => {
    const url = await instance(createMemoryBus());

    await expect(connect(`${url}/api/sync/Bad%20Room`)).rejects.toThrow('400');
    await expect(connect(`${url}/api/other`)).rejects.toThrow();
  });

  it('unsubscribes from the bus when the last socket in a room leaves', async () => {
    const bus = createMemoryBus();
    const subscribed: string[] = [];
    const tracking: Bus = {
      ...bus,
      async subscribe(channel, handler) {
        subscribed.push(channel);
        const unsubscribe = await bus.subscribe(channel, handler);
        return async () => {
          subscribed.splice(subscribed.indexOf(channel), 1);
          await unsubscribe();
        };
      },
    };
    const url = await instance(tracking);
    const a = await connect(`${url}/api/sync/room`);
    const b = await connect(`${url}/api/sync/room`);

    expect(subscribed).toEqual(['room:room']);
    a.ws.close();
    await a.closed;
    await settle();
    expect(subscribed).toEqual(['room:room']);
    b.ws.close();
    await b.closed;
    await settle();
    expect(subscribed).toEqual([]);
  });
});
