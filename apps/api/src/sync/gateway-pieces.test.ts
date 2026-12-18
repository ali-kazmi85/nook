import {
  createObject,
  getObjectsMap,
  getObjectsSorted,
  MAX_MESSAGE_BYTES,
  MAX_STROKE_POINTS,
  MAX_TEXT_LENGTH,
  MESSAGE_BYTE_BUDGET,
  type NewBoardObject,
} from '@nook/shared';
import { addNotes, newObjects } from '@nook/shared/test-fixtures';
import { afterEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { MemoryStore } from '../test/memory-store';
import { serveGateway, type TestServer } from '../test/ws';
import { YClient } from '../test/yclient';
import { createMemoryBus } from './bus';
import { createSyncGateway, DEFAULT_MESSAGE_BUDGET } from './gateway';

/**
 * Changes larger than one 1 MB frame, sent in pieces the way the browser's provider
 * sends them (ADR-011, #147), through a gateway with its default limits and budget.
 * Each piece is validated, stored and relayed like any update, in order.
 */
describe('sync gateway: changes sent in pieces', () => {
  let servers: TestServer[] = [];
  let clients: YClient[] = [];

  afterEach(async () => {
    for (const client of clients) client.destroy();
    await Promise.all(servers.map((server) => server.close()));
    servers = [];
    clients = [];
  });

  /** A gateway on `store`, never compacting, so every stored piece stays a row. */
  async function serve(store: MemoryStore) {
    const gateway = createSyncGateway({
      bus: createMemoryBus(),
      store,
      compactAfter: Number.MAX_SAFE_INTEGER,
      compactAfterBytes: Number.MAX_SAFE_INTEGER,
      log: () => undefined,
    });
    const server = await serveGateway(gateway);
    servers.push(server);
    return { server, url: `${server.url}/api/sync/room` };
  }

  function client(options: { paced?: boolean } = {}) {
    const created = new YClient(options);
    clients.push(created);
    return created;
  }

  /** How many objects the stored rows hold, read again only when rows were added. */
  const counted = new Map<string, { rows: number; objects: number }>();
  function storedCount(store: MemoryStore, boardId: string): number {
    const rows = store.updates.get(boardId)?.length ?? 0;
    const last = counted.get(boardId);
    if (last?.rows === rows) return last.objects;
    const objects = getObjectsMap(store.docOf(boardId)).size;
    counted.set(boardId, { rows, objects });
    return objects;
  }

  /** A 2,000-point pen stroke, as the pen tool commits one. */
  const stroke = (seed: number): NewBoardObject => ({
    ...newObjects.stroke,
    points: Array.from({ length: MAX_STROKE_POINTS * 2 }, (_, i) => seed + i * 0.37),
  });

  /**
   * The stored rows of `client`'s own changes, as clock ranges: each one once, in
   * order, with nothing missing.
   */
  function expectStoredOnceInOrder(store: MemoryStore, boardId: string, doc: Y.Doc) {
    const ranges = (store.updates.get(boardId) ?? []).flatMap(({ update }) => {
      const { from, to } = Y.parseUpdateMeta(update);
      const start = from.get(doc.clientID);
      const end = to.get(doc.clientID);
      return start === undefined || end === undefined ? [] : [[start, end]];
    });
    let next = 0;
    for (const [start, end] of ranges) {
      expect(start).toBe(next);
      next = end ?? next;
    }
    expect(next).toBe(Y.getState(doc.store, doc.clientID));
    return ranges.length;
  }

  it('stores and relays an offline backlog over 1 MB piece by piece, once each, in order', async () => {
    const store = new MemoryStore();
    const board = store.addBoard('room');
    const { url } = await serve(store);
    const bob = client();
    await bob.connect(url);
    const alice = client({ paced: true });
    for (let i = 0; i < 40; i++) createObject(alice.doc, stroke(i));
    expect(Y.encodeStateAsUpdate(alice.doc).byteLength).toBeGreaterThan(MAX_MESSAGE_BYTES);

    await alice.connect(url);

    await expect.poll(() => getObjectsMap(bob.doc).size, { timeout: 5_000 }).toBe(40);
    expect(getObjectsSorted(bob.doc)).toEqual(getObjectsSorted(alice.doc));
    expect(getObjectsSorted(store.docOf(board.id))).toEqual(getObjectsSorted(alice.doc));
    expect(expectStoredOnceInOrder(store, board.id, alice.doc)).toBeGreaterThanOrEqual(2);
    for (const { update } of store.updates.get(board.id) ?? []) {
      expect(update.byteLength).toBeLessThan(MAX_MESSAGE_BYTES);
    }
    expect(alice.closes).toEqual([]);
  }, 15_000);

  it('stores and relays one live change over 1 MB in pieces', async () => {
    const store = new MemoryStore();
    const board = store.addBoard('room');
    const { url } = await serve(store);
    const [alice, bob] = [client({ paced: true }), client()];
    await alice.connect(url);
    await bob.connect(url);

    addNotes(alice.doc, new Array<number>(110).fill(MAX_TEXT_LENGTH));

    await expect.poll(() => getObjectsMap(bob.doc).size, { timeout: 5_000 }).toBe(110);
    expect(getObjectsSorted(bob.doc)).toEqual(getObjectsSorted(alice.doc));
    expect(expectStoredOnceInOrder(store, board.id, alice.doc)).toBeGreaterThanOrEqual(3);
    expect(alice.closes).toEqual([]);
  }, 15_000);

  it('paces a backlog past the 8 MB burst within the default budget: never closed, all stored', async () => {
    expect(DEFAULT_MESSAGE_BUDGET.bytes).toBe(MESSAGE_BYTE_BUDGET.burst);
    const store = new MemoryStore();
    const board = store.addBoard('room');
    const { url } = await serve(store);
    const alice = client({ paced: true });
    addNotes(alice.doc, new Array<number>(850).fill(MAX_TEXT_LENGTH));
    expect(Y.encodeStateAsUpdate(alice.doc).byteLength).toBeGreaterThan(
      DEFAULT_MESSAGE_BUDGET.bytes,
    );

    await alice.connect(url);

    // Ends early, at the first close, if the gateway refuses the pace.
    await alice.until(
      () => alice.closes.length > 0 || storedCount(store, board.id) === 850,
      30_000,
    );
    expect(alice.closes).toEqual([]);
    expect(storedCount(store, board.id)).toBe(850);
    expectStoredOnceInOrder(store, board.id, alice.doc);
  }, 60_000);

  it('converges after the gateway restarts mid-transfer, with nothing lost or stored twice', async () => {
    const store = new MemoryStore();
    const board = store.addBoard('room');
    const first = await serve(store);
    const alice = client({ paced: true });
    addNotes(alice.doc, new Array<number>(600).fill(MAX_TEXT_LENGTH));
    const whole = Y.encodeStateAsUpdate(alice.doc).byteLength;

    await alice.connect(first.url);
    await alice.until(() => (store.updates.get(board.id) ?? []).length > 0);
    await first.server.close();
    servers = servers.filter((s) => s !== first.server);
    await alice.until(() => alice.closes.length === 1);
    const stored = getObjectsMap(store.docOf(board.id)).size;
    expect(stored).toBeGreaterThan(0);
    expect(stored).toBeLessThan(600);

    const second = await serve(store);
    await alice.connect(second.url);

    await alice.until(
      () => alice.closes.length > 1 || storedCount(store, board.id) === 600,
      30_000,
    );
    expect(alice.closes).toHaveLength(1);
    expect(storedCount(store, board.id)).toBe(600);
    expectStoredOnceInOrder(store, board.id, alice.doc);
    expect(getObjectsSorted(store.docOf(board.id))).toEqual(getObjectsSorted(alice.doc));
    // The second connection sent only what the first didn't get stored.
    expect(alice.docBytesSent).toBeLessThan(whole - stored * MAX_TEXT_LENGTH);
  }, 60_000);
});
