import { SyncCloseCode, SyncMessage } from '@nook/shared';
import * as encoding from 'lib0/encoding';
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
import { awarenessFrame, decodeFrame, HEARTBEAT_FRAME, updateFrame } from './protocol';
import { MAX_RESYNCS } from './room';

const quiet = () => undefined;

describe('parseSyncSlug', () => {
  it('accepts normalized board slugs, with or without a query string', () => {
    expect(parseSyncSlug('/api/sync/design-sync')).toBe('design-sync');
    expect(parseSyncSlug('/api/sync/design-sync?v=1&client=web')).toBe('design-sync');
    expect(parseSyncSlug('/api/sync/caf%C3%A9-2')).toBe('café-2');
    expect(parseSyncSlug('/api/sync/room/')).toBe('room');
    expect(parseSyncSlug(`/api/sync/${encodeURIComponent('हिन्दी-टीम')}`)).toBe('हिन्दी-टीम');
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
    seed.on('update', (u: Uint8Array) => void store.append(board.id, u, 'seed'));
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
    const spy: Bus = { ...bus, publish: async (c, m) => void published.push(m) };
    const { server } = setup({ bus: spy });
    const url = `${(await server).url}/api/sync/room`;
    const a = await connect(url);
    const b = await connect(url);
    await settle();
    const [aBefore, bBefore] = [a.received.length, b.received.length];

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

    for (let i = 0; i < 10; i++) raw.ws.send(HEARTBEAT_FRAME);

    expect(await raw.closed).toEqual({ code: SyncCloseCode.rateLimited, reason: 'rate limited' });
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
      encoding.writeVarString(update, '{"cursor":[1,2]}');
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
});
