import {
  getObjectsMap,
  getObjectText,
  HEARTBEAT_FRAME,
  SyncCloseCode,
  SyncMessage,
  updateObject,
} from '@nook/shared';
import * as encoding from 'lib0/encoding';
import net from 'node:net';
import { DrizzleQueryError } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import * as Y from 'yjs';
import { createMemoryRateLimiter } from '../rate-limit';
import { addNote, noteTexts } from '../test/board';
import { MemoryStore } from '../test/memory-store';
import { connect, serveGateway, settle, type TestServer } from '../test/ws';
import { YClient } from '../test/yclient';
import { createMemoryBus, type Bus } from './bus';
import {
  clientIp,
  createSyncGateway,
  DEFAULT_MESSAGE_BUDGET,
  parseSyncSlug,
  type GatewayOptions,
} from './gateway';
import { awarenessFrame, decodeFrame, syncStep1Frame, updateFrame } from './protocol';
import { MAX_RESYNCS } from './room';

const quiet = () => undefined;

/** An awareness frame announcing `state` for `clientId`. */
function presenceFrame(clientId: number, clock: number, json: string): Uint8Array {
  const update = encoding.createEncoder();
  encoding.writeVarUint(update, 1);
  encoding.writeVarUint(update, clientId);
  encoding.writeVarUint(update, clock);
  encoding.writeVarString(update, json);
  return awarenessFrame(encoding.toUint8Array(update));
}

/** Sends a raw upgrade request on a plain TCP socket (no WebSocket client). */
function rawUpgrade(url: string, path: string): Promise<net.Socket> {
  const { port } = new URL(url);
  return new Promise((resolve) => {
    const socket = net.connect(Number(port), '127.0.0.1', () => {
      socket.write(
        `GET ${path} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
          'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n',
      );
      resolve(socket);
    });
    socket.on('error', () => undefined);
  });
}

describe('parseSyncSlug', () => {
  it('accepts normalized board slugs, with or without a query string', () => {
    expect(parseSyncSlug('/api/sync/design-sync')).toBe('design-sync');
    expect(parseSyncSlug('/api/sync/design-sync?v=1&client=web')).toBe('design-sync');
    expect(parseSyncSlug('/api/sync/caf%C3%A9-2')).toBe('café-2');
    expect(parseSyncSlug('/api/sync/room/')).toBe('room');
    expect(parseSyncSlug(`/api/sync/${encodeURIComponent('हिन्दी-टीम')}`)).toBe('हिन्दी-टीम');
    expect(parseSyncSlug(`/api/sync/${encodeURIComponent('میخواهم')}`)).toBe('میخواهم');
  });

  it('rejects anything that is not already a normalized board slug', () => {
    for (const url of [
      undefined,
      '/api/sync/',
      '/api/sync/?x=1',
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
      `/api/sync/${encodeURIComponent('\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645')}`,
      '/api/sync/a%E2%80%8Cb',
      '/api/sync/a%E2%80%8Db',
      '/api/health',
    ]) {
      expect(parseSyncSlug(url), url).toBeNull();
    }
  });
});

describe('clientIp', () => {
  const req = (headers: Record<string, string>) =>
    ({ headers, socket: { remoteAddress: '10.0.0.1' } }) as never;

  it('uses the first x-forwarded-for entry only behind a trusted proxy', () => {
    const forwarded = req({ 'x-forwarded-for': '203.0.113.7, 10.1.1.1' });
    expect(clientIp(forwarded, true)).toBe('203.0.113.7');
    expect(clientIp(forwarded, false)).toBe('10.0.0.1');
    expect(clientIp(req({}), true)).toBe('10.0.0.1');
  });
});

describe('sync gateway', () => {
  let servers: TestServer[] = [];
  let clients: YClient[] = [];

  afterEach(async () => {
    for (const client of clients) client.destroy();
    await Promise.all(servers.map((server) => server.close()));
    servers = [];
    clients = [];
  });

  async function instance(store: MemoryStore, options: Partial<GatewayOptions> = {}) {
    const gateway = createSyncGateway({ bus: createMemoryBus(), store, log: quiet, ...options });
    const server = await serveGateway(gateway);
    servers.push(server);
    return server;
  }

  function client() {
    const c = new YClient();
    clients.push(c);
    return c;
  }

  async function joined(url: string) {
    const c = client();
    await c.connect(url);
    return c;
  }

  function setup(options: Partial<GatewayOptions> = {}) {
    const store = new MemoryStore();
    const board = store.addBoard('room');
    return { store, board, server: instance(store, options) };
  }

  it('syncs edits between two clients and persists each one', async () => {
    const { store, board, server } = setup();
    const url = `${(await server).url}/api/sync/room`;
    const [a, b] = [await joined(url), await joined(url)];

    addNote(a.doc, 'from a');
    addNote(b.doc, 'from b');

    await a.until(() => noteTexts(a.doc).length === 2);
    await b.until(() => noteTexts(b.doc).length === 2);
    expect(noteTexts(a.doc)).toEqual(['from a', 'from b']);
    expect(noteTexts(b.doc)).toEqual(['from a', 'from b']);
    expect(noteTexts(store.docOf(board.id))).toEqual(['from a', 'from b']);
  });

  it('accepts a query string on the upgrade path', async () => {
    const { server } = setup();

    const c = await joined(`${(await server).url}/api/sync/room?client=web&v=1`);

    expect(c.ws?.readyState).toBe(WebSocket.OPEN);
  });

  it('gives a late joiner the full board from the store', async () => {
    const { store, board, server } = setup();
    const seed = new Y.Doc();
    seed.on('update', (u: Uint8Array) => void store.append(board.id, [u], 'seed'));
    addNote(seed, 'already here');
    const url = `${(await server).url}/api/sync/room`;
    const a = await joined(url);
    addNote(a.doc, 'live');
    await settle();

    const late = await joined(url);

    expect(noteTexts(late.doc)).toEqual(['already here', 'live']);
  });

  it('fans out across instances sharing a bus, exactly once', async () => {
    const store = new MemoryStore();
    store.addBoard('room');
    const bus = createMemoryBus();
    const first = await instance(store, { bus });
    const second = await instance(store, { bus });
    const a = await joined(`${first.url}/api/sync/room`);
    const b = await joined(`${second.url}/api/sync/room`);
    const raw = await connect(`${second.url}/api/sync/room`);
    const before = raw.received.length;

    addNote(a.doc, 'cross');

    await b.until(() => noteTexts(b.doc).includes('cross'));
    await settle();
    const updates = raw.received.slice(before).filter((f) => decodeFrame(f)?.type === 'doc-update');
    expect(updates).toHaveLength(1);
  });

  it('answers a heartbeat on the same socket only and never publishes it', async () => {
    const bus = createMemoryBus();
    const published: unknown[] = [];
    // Reports a second receiver, so the room publishes as if another instance listened.
    const spy: Bus = {
      ...bus,
      publish: async (c, m) => {
        published.push(m);
        return 2;
      },
    };
    const { server } = setup({ bus: spy, peerReplyTimeoutMs: 10 });
    const url = `${(await server).url}/api/sync/room`;
    const a = await connect(url);
    const b = await connect(url);
    await settle();
    const [aBefore, bBefore] = [a.received.length, b.received.length];
    published.length = 0;

    a.ws.send(HEARTBEAT_FRAME);

    expect((await a.waitFor(aBefore + 1)).at(-1)).toEqual(HEARTBEAT_FRAME);
    await settle();
    expect(b.received.length).toBe(bBefore);
    expect(published).toEqual([]);
  });

  it('rejects bad upgrades: invalid slug 400, unknown board 404, other paths dropped', async () => {
    const { server } = setup();
    const { url } = await server;

    await expect(connect(`${url}/api/sync/Bad%20Room`)).rejects.toThrow('400');
    await expect(connect(`${url}/api/sync/no-such-board`)).rejects.toThrow('404');
    await expect(connect(`${url}/api/other`)).rejects.toThrow();
  });

  it('limits connections per IP with 429', async () => {
    const { server } = setup({
      connectionLimiter: createMemoryRateLimiter({ limit: 2, windowMs: 60_000 }),
    });
    const url = `${(await server).url}/api/sync/room`;

    await connect(url);
    await connect(url);
    await expect(connect(url)).rejects.toThrow('429');
  });

  it('closes with 4429 when a connection exceeds its message budget', async () => {
    const { server } = setup({
      messageBudget: { ...DEFAULT_MESSAGE_BUDGET, messages: 5, messagesPerSecond: 1 },
    });
    const raw = await connect(`${(await server).url}/api/sync/room`);
    let closed: { code: number; reason: string } | undefined;
    void raw.closed.then((close) => (closed = close));

    for (let i = 0; i < 10; i++) raw.ws.send(HEARTBEAT_FRAME);

    await expect
      .poll(() => closed, { timeout: 3_000 })
      .toEqual({ code: SyncCloseCode.rateLimited, reason: 'rate limited' });
  });

  it('gives awareness its own, tighter budget than other frames', async () => {
    const { server } = setup({
      messageBudget: { ...DEFAULT_MESSAGE_BUDGET, awareness: 3, awarenessPerSecond: 1 },
    });
    const url = `${(await server).url}/api/sync/room`;
    const beats = await connect(url);
    const cursors = await connect(url);
    const presence = (clock: number) => {
      const update = encoding.createEncoder();
      encoding.writeVarUint(update, 1);
      encoding.writeVarUint(update, 42);
      encoding.writeVarUint(update, clock);
      encoding.writeVarString(update, '{"cursor":{"x":1,"y":2}}');
      return awarenessFrame(encoding.toUint8Array(update));
    };

    for (let i = 0; i < 10; i++) beats.ws.send(HEARTBEAT_FRAME);
    for (let i = 1; i <= 10; i++) cursors.ws.send(presence(i));

    expect(await cursors.closed).toEqual({
      code: SyncCloseCode.rateLimited,
      reason: 'rate limited',
    });
    await settle();
    expect(beats.ws.readyState).toBe(WebSocket.OPEN);
  });

  it('closes with 4000 rotate after the rotation interval', async () => {
    const { server } = setup({ rotateAfterMs: 30 });
    const raw = await connect(`${(await server).url}/api/sync/room`);

    expect(await raw.closed).toEqual({ code: SyncCloseCode.rotate, reason: 'rotate' });
  });

  it('closes with 1009 when a message exceeds the size limit', async () => {
    const { server } = setup({ maxMessageBytes: 16 });
    const raw = await connect(`${(await server).url}/api/sync/room`);

    raw.ws.send(Buffer.alloc(17));

    expect((await raw.closed).code).toBe(SyncCloseCode.tooLarge);
  });

  it('closes with 4400 on a frame that is not a protocol message', async () => {
    const { server } = setup();
    const raw = await connect(`${(await server).url}/api/sync/room`);

    raw.ws.send(Uint8Array.of(99, 1, 2));

    expect((await raw.closed).code).toBe(SyncCloseCode.invalidMessage);
  });

  it('rejects an invalid update with 4422 and keeps it out of the store and other clients', async () => {
    const { store, board, server } = setup();
    const url = `${(await server).url}/api/sync/room`;
    const peer = await joined(url);
    const raw = await connect(url);
    const evil = new Y.Doc();
    evil.getArray('junk').push([1]);

    raw.ws.send(updateFrame(Y.encodeStateAsUpdate(evil)));

    expect(await raw.closed).toEqual({
      code: SyncCloseCode.updateRejected,
      reason: 'unknown-root',
    });
    addNote(peer.doc, 'still works');
    const late = await joined(url);
    expect(late.doc.share.has('junk')).toBe(false);
    expect(noteTexts(late.doc)).toEqual(['still works']);
    expect(store.docOf(board.id).share.has('junk')).toBe(false);
  });

  it('answers an update with missing dependencies by re-syncing instead of closing', async () => {
    const { store, board, server } = setup();
    const raw = await connect(`${(await server).url}/api/sync/room`);
    const offline = new Y.Doc();
    addNote(offline, 'never sent');
    const before = Y.encodeStateVector(offline);
    addNote(offline, 'depends on it');
    await settle();
    const count = raw.received.length;

    raw.ws.send(updateFrame(Y.encodeStateAsUpdate(offline, before)));

    const [reply] = (await raw.waitFor(count + 1)).slice(count);
    expect(reply && decodeFrame(reply)?.type).toBe('sync-step1');
    expect(raw.ws.readyState).toBe(WebSocket.OPEN);
    expect(store.updates.get(board.id)).toEqual([]);

    raw.ws.send(updateFrame(Y.encodeStateAsUpdate(offline)));
    await vi.waitFor(() => expect(noteTexts(store.docOf(board.id))).toHaveLength(2));
  });

  it(`closes a socket that keeps sending missing dependencies after ${MAX_RESYNCS} re-syncs`, async () => {
    const { server } = setup();
    const raw = await connect(`${(await server).url}/api/sync/room`);
    const offline = new Y.Doc();
    addNote(offline, 'never sent');
    const before = Y.encodeStateVector(offline);
    addNote(offline, 'gap');
    const gapped = updateFrame(Y.encodeStateAsUpdate(offline, before));

    for (let i = 0; i <= MAX_RESYNCS; i++) raw.ws.send(gapped);

    expect(await raw.closed).toEqual({
      code: SyncCloseCode.updateRejected,
      reason: 'missing-deps',
    });
  });

  it('does not store or relay an update the board already has', async () => {
    const { store, board, server } = setup();
    const url = `${(await server).url}/api/sync/room`;
    const a = await joined(url);
    const raw = await connect(url);
    addNote(a.doc, 'once');
    await vi.waitFor(() => expect(store.updates.get(board.id)).toHaveLength(1));
    await settle();
    const count = raw.received.length;

    a.ws?.send(updateFrame(Y.encodeStateAsUpdate(a.doc)));
    await settle();

    expect(store.updates.get(board.id)).toHaveLength(1);
    expect(raw.received.length).toBe(count);
  });

  it('closes with 4500 and relays nothing when the update cannot be persisted', async () => {
    const events: Record<string, unknown>[] = [];
    const { store, board, server } = setup({ log: (e) => events.push(e) });
    const url = `${(await server).url}/api/sync/room`;
    const a = await joined(url);
    const b = await joined(url);
    store.failAppends = new Error('db down');

    addNote(a.doc, 'lost?');

    await a.until(() => a.closes.length > 0);
    expect(a.closes[0]?.code).toBe(SyncCloseCode.persistFailed);
    expect(events.some((e) => e.event === 'persist_fail')).toBe(true);
    await settle();
    expect(noteTexts(b.doc)).toEqual([]);

    store.failAppends = null;
    await a.connect(url);
    await b.until(() => noteTexts(b.doc).includes('lost?'));
    expect(noteTexts(store.docOf(board.id))).toEqual(['lost?']);
  });

  it('relays presence and removes a departed client from everyone, across instances', async () => {
    const store = new MemoryStore();
    store.addBoard('room');
    const bus = createMemoryBus();
    const first = await instance(store, { bus });
    const second = await instance(store, { bus });
    const a = await joined(`${first.url}/api/sync/room`);
    const b = await joined(`${second.url}/api/sync/room`);

    a.awareness.setLocalState({ name: 'Ada', cursor: { x: 1, y: 2 } });

    await b.until(() => b.awareness.getStates().get(a.doc.clientID)?.name === 'Ada');
    const late = await joined(`${second.url}/api/sync/room`);
    await late.until(() => late.awareness.getStates().has(a.doc.clientID));

    await a.disconnect();
    await b.until(() => !b.awareness.getStates().has(a.doc.clientID));
    await late.until(() => !late.awareness.getStates().has(a.doc.clientID));
  });

  it('answers a presence query with every known state', async () => {
    const { server } = setup();
    const url = `${(await server).url}/api/sync/room`;
    const a = await joined(url);
    a.awareness.setLocalState({ name: 'Ada' });
    const raw = await connect(url);
    await settle();
    const count = raw.received.length;
    const query = encoding.createEncoder();
    encoding.writeVarUint(query, SyncMessage.queryAwareness);

    raw.ws.send(encoding.toUint8Array(query));

    const [reply] = (await raw.waitFor(count + 1)).slice(count);
    expect(reply && decodeFrame(reply)?.type).toBe('awareness');
  });

  it('drops a receiver that stops draining its buffer, without affecting the room', async () => {
    const events: Record<string, unknown>[] = [];
    const { server } = setup({
      maxBufferedBytes: 1024 * 1024,
      log: (event) => events.push(event),
    });
    const url = `${(await server).url}/api/sync/room`;
    const sender = await joined(url);
    const fast = await joined(url);
    const slow = await connect(url);
    slow.ws.pause();

    // ~270 KB per update, paced so the fast receiver drains while the slow one piles up.
    const text = 'x'.repeat(9_000);
    const perUpdate = 30;
    for (let i = 1; i <= 60; i++) {
      sender.doc.transact(() => {
        for (let n = 0; n < perUpdate; n++) addNote(sender.doc, `${i}-${n}${text}`);
      });
      await fast.until(() => noteTexts(fast.doc).length === i * perUpdate);
      if (events.some((event) => event.event === 'ws_slow_consumer')) break;
    }
    expect(events.some((event) => event.event === 'ws_slow_consumer')).toBe(true);
    slow.ws.resume();
    expect((await slow.closed).code).toBe(SyncCloseCode.slowConsumer);
    expect(sender.ws?.readyState).toBe(WebSocket.OPEN);
    expect(fast.ws?.readyState).toBe(WebSocket.OPEN);
  });

  it('sends a joiner a board larger than the buffer cap, since nothing is queued yet (#24)', async () => {
    const { store, board, server } = setup({ maxBufferedBytes: 64 * 1024 });
    const seed = new Y.Doc();
    for (let i = 0; i < 20; i++) addNote(seed, `${i}${'x'.repeat(9_000)}`);
    await store.append(board.id, [Y.encodeStateAsUpdate(seed)], 'seed');

    const late = client();
    void late.connect(`${(await server).url}/api/sync/room`);

    await expect.poll(() => noteTexts(late.doc).length, { timeout: 3_000 }).toBe(20);
    expect(late.closes).toEqual([]);
  });

  it('closes with 4429 a socket asking for the board again while its answer is on the way (#24)', async () => {
    const { server } = setup();
    const raw = await connect(`${(await server).url}/api/sync/room`);
    let closed: { code: number; reason: string } | undefined;
    void raw.closed.then((close) => (closed = close));

    const empty = syncStep1Frame(Y.encodeStateVector(new Y.Doc()));
    raw.ws.send(empty);
    raw.ws.send(empty);

    await expect
      .poll(() => closed, { timeout: 3_000 })
      .toEqual({ code: SyncCloseCode.rateLimited, reason: 'rate limited' });
  });

  it('subscribes to board:<id> once and unsubscribes when the last socket leaves', async () => {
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
    const { board, server } = setup({ bus: tracking });
    const url = `${(await server).url}/api/sync/room`;
    const a = await connect(url);
    const b = await connect(url);

    expect(subscribed).toEqual([`board:${board.id}`]);
    a.ws.close();
    await a.closed;
    await settle();
    expect(subscribed).toEqual([`board:${board.id}`]);
    b.ws.close();
    await b.closed;
    await settle();
    expect(subscribed).toEqual([]);
  });

  it('compacts in the background with waitUntil after N updates', async () => {
    const background: Promise<unknown>[] = [];
    const { store, board, server } = setup({
      compactAfter: 3,
      waitUntil: (p) => void background.push(p),
    });
    const a = await joined(`${(await server).url}/api/sync/room`);

    for (const text of ['1', '2', '3']) addNote(a.doc, text);

    await vi.waitFor(() => expect(background).toHaveLength(1));
    await Promise.all(background);
    expect(store.compactions).toBe(1);
    expect(store.updates.get(board.id)).toHaveLength(1);
    expect(noteTexts(store.docOf(board.id))).toEqual(['1', '2', '3']);
  });

  it('logs connect, load, update latency and disconnect as structured events', async () => {
    const events: Record<string, unknown>[] = [];
    const { board, server } = setup({ log: (e) => events.push(e) });
    const a = await joined(`${(await server).url}/api/sync/room`);
    addNote(a.doc, 'hi');
    await vi.waitFor(() => expect(events.some((e) => e.event === 'doc_update')).toBe(true));
    await a.disconnect();
    await vi.waitFor(() => expect(events.some((e) => e.event === 'ws_disconnect')).toBe(true));

    const byName = (name: string) => events.find((e) => e.event === name);
    expect(byName('ws_connect')).toMatchObject({ board: board.id });
    expect(byName('board_load')).toMatchObject({
      board: board.id,
      board_load_ms: expect.any(Number),
    });
    expect(byName('doc_update')).toMatchObject({ sync_latency_ms: expect.any(Number) });
    expect(byName('ws_disconnect')).toMatchObject({ code: 1005 });
    expect(JSON.stringify(events)).not.toContain('"room"');
  });
  it('survives a client that resets the connection while the upgrade is being admitted', async () => {
    const events: Record<string, unknown>[] = [];
    const store = new MemoryStore();
    store.addBoard('room');
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const findBoard = store.findBoard.bind(store);
    store.findBoard = async (slug) => {
      await gate;
      return findBoard(slug);
    };
    const server = await instance(store, { log: (e) => events.push(e) });

    const socket = await rawUpgrade(server.url, '/api/sync/room');
    await settle(20);
    socket.resetAndDestroy();
    await settle(50);
    release();
    await settle(50);

    const c = await joined(`${server.url}/api/sync/room`);
    expect(c.ws?.readyState).toBe(WebSocket.OPEN);
  });

  it('caps concurrent sockets per IP on an instance, freeing a slot when one closes', async () => {
    const { server } = setup({ maxSocketsPerIp: 2 });
    const url = `${(await server).url}/api/sync/room`;
    const a = await connect(url);
    await connect(url);

    await expect(connect(url)).rejects.toThrow('429');
    a.ws.close();
    await a.closed;
    await settle();
    await expect(connect(url)).resolves.toBeDefined();
  });

  it('refuses the upgrade with 503 when the connection limiter itself fails', async () => {
    const { server } = setup({
      connectionLimiter: {
        hit: () => Promise.reject(new Error('boom')),
        close: async () => undefined,
      },
    });

    await expect(connect(`${(await server).url}/api/sync/room`)).rejects.toThrow('503');
  });

  it('never logs a failed query, so slugs and update bytes stay out of the logs', async () => {
    const events: Record<string, unknown>[] = [];
    const store = new MemoryStore();
    store.addBoard('room');
    const server = await instance(store, { log: (e) => events.push(e) });
    const url = `${server.url}/api/sync/room`;
    const a = await joined(url);
    const queryError = (params: unknown[]) =>
      new DrizzleQueryError('insert into board_updates ...', params, new Error('db down'));
    store.failAppends = queryError(['super-secret-note-text']);
    addNote(a.doc, 'super-secret-note-text');
    await a.until(() => a.closes.length > 0);
    store.findBoard = () => Promise.reject(queryError(['private-board-name']));
    await expect(connect(`${server.url}/api/sync/private-board-name`)).rejects.toThrow('503');

    const logged = JSON.stringify(events);
    expect(events.map((e) => e.event)).toEqual(
      expect.arrayContaining(['persist_fail', 'board_lookup_fail']),
    );
    expect(logged).not.toContain('super-secret-note-text');
    expect(logged).not.toContain('private-board-name');
    expect(logged).not.toContain('Failed query');
  });

  it('keeps handling updates after one fails unexpectedly, and still releases the room', async () => {
    const bus = createMemoryBus();
    let subscriptions = 0;
    const tracking: Bus = {
      ...bus,
      async subscribe(channel, handler) {
        subscriptions += 1;
        const unsubscribe = await bus.subscribe(channel, handler);
        return async () => {
          subscriptions -= 1;
          await unsubscribe();
        };
      },
    };
    let throwOnce = true;
    const events: Record<string, unknown>[] = [];
    const { store, board, server } = setup({
      bus: tracking,
      log: (e) => {
        events.push(e);
        if (e.event === 'doc_update' && throwOnce) {
          throwOnce = false;
          throw new Error('log sink broke');
        }
      },
    });
    const url = `${(await server).url}/api/sync/room`;
    const a = await joined(url);
    const b = await joined(url);

    addNote(b.doc, 'first');
    await vi.waitFor(() => expect(events.some((e) => e.event === 'update_fail')).toBe(true));
    addNote(a.doc, 'second');
    await vi.waitFor(() => expect(noteTexts(store.docOf(board.id))).toEqual(['first', 'second']));

    a.destroy();
    b.destroy();
    await vi.waitFor(() => expect(subscriptions).toBe(0));
  });

  it('re-syncs a delete of content the server lacks without reloading the board', async () => {
    const { store, server } = setup();
    const raw = await connect(`${(await server).url}/api/sync/room`);
    const offline = new Y.Doc();
    const id = addNote(offline, 'unseen');
    const before = Y.encodeStateVector(offline);
    getObjectsMap(offline).delete(id);
    const deleteOnly = Y.encodeStateAsUpdate(offline, before);
    await settle();
    const [loads, count] = [store.loads, raw.received.length];

    raw.ws.send(updateFrame(deleteOnly));

    const [reply] = (await raw.waitFor(count + 1)).slice(count);
    expect(reply && decodeFrame(reply)?.type).toBe('sync-step1');
    expect(store.loads).toBe(loads);
  });

  it('spaces board reloads after rejected updates at least the reload interval apart', async () => {
    const store = new MemoryStore();
    store.addBoard('room');
    const loadedAt: number[] = [];
    const load = store.load.bind(store);
    store.load = (id) => {
      loadedAt.push(performance.now());
      return load(id);
    };
    const server = await instance(store, { reloadIntervalMs: 200 });
    const url = `${server.url}/api/sync/room`;
    await joined(url); // keeps the room open throughout
    const sockets = await Promise.all([1, 2, 3].map(() => connect(url)));
    await settle();
    const evil = new Y.Doc();
    evil.getArray('junk').push([1]);
    const frame = updateFrame(Y.encodeStateAsUpdate(evil));

    for (const raw of sockets) raw.ws.send(frame);
    await Promise.all(sockets.map((raw) => raw.closed));
    const late = await joined(url);

    expect(late.doc.share.has('junk')).toBe(false);
    const gaps = loadedAt.slice(1).map((t, i) => t - (loadedAt[i] ?? 0));
    expect(gaps.length).toBeGreaterThan(0);
    for (const gap of gaps) expect(gap).toBeGreaterThanOrEqual(195);
  });

  it('compacts once the uncompacted updates reach a byte threshold', async () => {
    const background: Promise<unknown>[] = [];
    const { store, server } = setup({
      compactAfterBytes: 2_000,
      waitUntil: (p) => void background.push(p),
    });
    const a = await joined(`${(await server).url}/api/sync/room`);

    addNote(a.doc, 'x'.repeat(3_000));

    await vi.waitFor(() => expect(background).toHaveLength(1));
    await Promise.all(background);
    expect(store.compactions).toBe(1);
  });

  it('drops presence that fails the schema or the size cap, keeping the socket and its doc sync', async () => {
    const events: Record<string, unknown>[] = [];
    const { store, board, server } = setup({ log: (e) => events.push(e) });
    const url = `${(await server).url}/api/sync/room`;
    const peer = await joined(url);
    const sender = await joined(url);
    const raw = sender.ws as WebSocket;

    raw.send(presenceFrame(7, 1, JSON.stringify({ cursor: { x: 'left' } })));
    raw.send(presenceFrame(8, 1, JSON.stringify({ pad: 'x'.repeat(200_000) })));
    addNote(sender.doc, 'still syncing');

    await peer.until(() => noteTexts(peer.doc).includes('still syncing'));
    await vi.waitFor(() => expect(noteTexts(store.docOf(board.id))).toEqual(['still syncing']));
    expect(raw.readyState).toBe(WebSocket.OPEN);
    expect(peer.awareness.getStates().has(7)).toBe(false);
    expect(peer.awareness.getStates().has(8)).toBe(false);
    expect(events.filter((e) => e.event === 'awareness_rejected')).toHaveLength(2);
  });

  it("drops presence claiming another participant's client id, relaying the rest", async () => {
    const { store, board, server } = setup();
    const url = `${(await server).url}/api/sync/room`;
    const ada = await joined(url);
    const watcher = await joined(url);
    ada.awareness.setLocalState({ name: 'Ada' });
    await watcher.until(() => watcher.awareness.getStates().has(ada.doc.clientID));
    const impostor = await joined(url);
    const update = encoding.createEncoder();
    encoding.writeVarUint(update, 2);
    for (const [id, name] of [
      [ada.doc.clientID, 'Mallory'],
      [4242, 'Mal'],
    ] as const) {
      encoding.writeVarUint(update, id);
      encoding.writeVarUint(update, 99);
      encoding.writeVarString(update, JSON.stringify({ name }));
    }

    impostor.ws?.send(awarenessFrame(encoding.toUint8Array(update)));
    addNote(impostor.doc, 'doc sync unaffected');

    await watcher.until(() => watcher.awareness.getStates().has(4242));
    expect(watcher.awareness.getStates().get(ada.doc.clientID)).toEqual({ name: 'Ada' });
    expect(impostor.ws?.readyState).toBe(WebSocket.OPEN);
    await vi.waitFor(() =>
      expect(noteTexts(store.docOf(board.id))).toEqual(['doc sync unaffected']),
    );
  });

  it('keeps local presence ownership when another instance relays a removal for that id', async () => {
    const store = new MemoryStore();
    const board = store.addBoard('room');
    const bus = createMemoryBus();
    const first = await instance(store, { bus });
    const second = await instance(store, { bus });
    const ada = await joined(`${first.url}/api/sync/room`);
    const watcher = await joined(`${first.url}/api/sync/room`);
    ada.awareness.setLocalState({ name: 'Ada' });
    await watcher.until(() => watcher.awareness.getStates().has(ada.doc.clientID));
    const id = ada.doc.clientID;

    // Another instance (one that never heard Ada) relays a state and a removal for her id.
    const channel = `board:${board.id}`;
    await bus.publish(channel, {
      origin: 'other',
      data: presenceFrame(id, 1_000, '{"name":"Remote"}'),
    });
    await bus.publish(channel, { origin: 'other', data: presenceFrame(id, 1_001, 'null') });
    // And a socket on the second instance, which did hear her, tries the same.
    const remote = await connect(`${second.url}/api/sync/room`);
    remote.ws.send(presenceFrame(id, 2_000, JSON.stringify({ name: 'Remote' })));
    remote.ws.send(presenceFrame(id, 2_001, 'null'));
    const impostor = await connect(`${first.url}/api/sync/room`);
    impostor.ws.send(presenceFrame(id, 3_000, JSON.stringify({ name: 'Mallory' })));
    await settle();

    expect(watcher.awareness.getStates().get(id)).toEqual({ name: 'Ada' });
    ada.awareness.setLocalState({ name: 'Ada', cursor: { x: 1, y: 1 } });
    await watcher.until(() => watcher.awareness.getStates().get(id)?.cursor !== undefined);
  });

  it('persists a note created and moved before the first sync, without re-syncing', async () => {
    const events: Record<string, unknown>[] = [];
    const { store, board, server } = setup({ log: (e) => events.push(e) });
    const offline = client();
    const id = addNote(offline.doc, 'made offline');
    updateObject(offline.doc, id, { x: 480 });
    updateObject(offline.doc, id, { x: 500, y: 60 });

    await offline.connect(`${(await server).url}/api/sync/room`);

    await vi.waitFor(() =>
      expect(getObjectsMap(store.docOf(board.id)).get(id)?.get('x')).toBe(500),
    );
    expect(getObjectsMap(store.docOf(board.id)).get(id)?.get('y')).toBe(60);
    expect(offline.ws?.readyState).toBe(WebSocket.OPEN);
    expect(events.filter((e) => e.event === 'update_resync')).toEqual([]);
  });

  it('accepts a live update that inserts and deletes in one transaction', async () => {
    const events: Record<string, unknown>[] = [];
    const { store, board, server } = setup({ log: (e) => events.push(e) });
    const a = await joined(`${(await server).url}/api/sync/room`);
    const id = addNote(a.doc, '');
    await vi.waitFor(() => expect(store.updates.get(board.id)).toHaveLength(1));

    a.doc.transact(() => {
      const text = getObjectText(a.doc, id);
      text?.insert(0, 'helo');
      text?.delete(2, 1);
      text?.insert(2, 'l');
      updateObject(a.doc, id, { x: 10 });
      updateObject(a.doc, id, { x: 20 });
    });

    await vi.waitFor(() =>
      expect(getObjectText(store.docOf(board.id), id)?.toString()).toBe('helo'),
    );
    expect(getObjectsMap(store.docOf(board.id)).get(id)?.get('x')).toBe(20);
    expect(events.filter((e) => e.event === 'update_resync')).toEqual([]);
  });

  it('counts bytes appended during a compaction towards the next one', async () => {
    const background: Promise<unknown>[] = [];
    const { store, board, server } = setup({
      compactAfterBytes: 2_000,
      waitUntil: (p) => void background.push(p),
    });
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const compact = store.compact.bind(store);
    store.compact = async (id) => {
      await gate;
      return compact(id);
    };
    const a = await joined(`${(await server).url}/api/sync/room`);

    addNote(a.doc, 'x'.repeat(3_000));
    await vi.waitFor(() => expect(background).toHaveLength(1));
    addNote(a.doc, 'y'.repeat(3_000));
    await vi.waitFor(() => expect(noteTexts(store.docOf(board.id))).toHaveLength(2));
    release();
    await Promise.all(background);
    addNote(a.doc, 'tiny');

    await vi.waitFor(() => expect(background).toHaveLength(2));
  });

  it('releases the room if an upgrade fails after joining it', async () => {
    const bus = createMemoryBus();
    let failSubscribe = true;
    const flaky: Bus = {
      ...bus,
      async subscribe(channel, handler) {
        if (failSubscribe) {
          failSubscribe = false;
          throw new Error('redis down');
        }
        return bus.subscribe(channel, handler);
      },
    };
    const { server } = setup({
      bus: flaky,
      log: (e) => {
        if (e.event === 'bus_subscribe_fail') throw new Error('log sink broke');
      },
    });
    const url = `${(await server).url}/api/sync/room`;

    await expect(connect(url)).rejects.toThrow();
    const c = await joined(url);

    expect(c.ws?.readyState).toBe(WebSocket.OPEN);
  });
});
