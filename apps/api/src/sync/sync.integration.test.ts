import { randomUUID } from 'node:crypto';
import { getObjectsMap, getObjectText, updateObject } from '@nook/shared';
import { count, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb, type DbHandle } from '../db/client';
import { createBoardIfAbsent, loadBoardState } from '../db/repository';
import { boardSnapshots, boardUpdates } from '../db/schema';
import { testDatabaseUrl } from '../db/test-database';
import { addNote, noteTexts } from '../test/board';
import { localRedisUrl } from '../test/redis';
import { serveGateway, type TestServer } from '../test/ws';
import { YClient } from '../test/yclient';
import { createRedisBus, type Bus } from './bus';
import { createSyncGateway, type GatewayOptions } from './gateway';
import { createDbStore } from './store';
import WebSocket from 'ws';
import * as Y from 'yjs';

const databaseUrl = testDatabaseUrl();
const redisUrl = localRedisUrl();

/**
 * The realtime acceptance criteria of #19 against real Postgres and Redis (CI's
 * service containers, or local Docker): every gateway instance has its own Redis
 * connections, like separate Vercel function instances.
 */
describe.skipIf(!databaseUrl || !redisUrl)('realtime gateway on Postgres + Redis', () => {
  let handle: DbHandle;
  let servers: TestServer[] = [];
  let buses: Bus[] = [];
  let clients: YClient[] = [];

  beforeAll(() => {
    handle = createDb(databaseUrl ?? '');
  });

  afterAll(() => handle.close());

  afterEach(async () => {
    for (const client of clients) client.destroy();
    await Promise.all(servers.map((server) => server.close()));
    await Promise.all(buses.map((bus) => bus.close()));
    servers = [];
    buses = [];
    clients = [];
  });

  async function instance(options: Partial<GatewayOptions> = {}): Promise<TestServer> {
    const bus = createRedisBus(redisUrl ?? '');
    buses.push(bus);
    const gateway = createSyncGateway({
      bus,
      store: createDbStore(handle.db),
      log: () => undefined,
      ...options,
    });
    const server = await serveGateway(gateway);
    servers.push(server);
    return server;
  }

  async function board() {
    const slug = `it-${randomUUID().slice(0, 8)}`;
    const { board } = await createBoardIfAbsent(handle.db, slug, slug);
    return board;
  }

  function client() {
    const c = new YClient();
    clients.push(c);
    return c;
  }

  async function joined(server: TestServer, slug: string) {
    const c = client();
    await c.connect(`${server.url}/api/sync/${slug}`);
    return c;
  }

  async function storedRows(boardId: string): Promise<number> {
    const [row] = await handle.db
      .select({ n: count() })
      .from(boardUpdates)
      .where(eq(boardUpdates.boardId, boardId));
    return row?.n ?? 0;
  }

  async function storedTexts(boardId: string): Promise<string[]> {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, (await loadBoardState(handle.db, boardId)).update);
    return noteTexts(doc);
  }

  it('two clients on different instances converge (RT-01)', async () => {
    const { id, slug } = await board();
    const [first, second] = [await instance(), await instance()];
    const a = await joined(first, slug);
    const b = await joined(second, slug);

    addNote(a.doc, 'a1');
    addNote(b.doc, 'b1');
    addNote(a.doc, 'a2');

    const all = ['a1', 'a2', 'b1'];
    await a.until(() => noteTexts(a.doc).length === 3);
    await b.until(() => noteTexts(b.doc).length === 3);
    expect(noteTexts(a.doc)).toEqual(all);
    expect(noteTexts(b.doc)).toEqual(all);
    await vi.waitFor(async () => expect(await storedTexts(id)).toEqual(all));
  });

  it('a late joiner on a fresh instance receives the full state from Postgres (RT-02)', async () => {
    const { id, slug } = await board();
    const first = await instance();
    const a = await joined(first, slug);
    for (const text of ['one', 'two', 'three']) addNote(a.doc, text);
    await vi.waitFor(async () => expect(await storedRows(id)).toBe(3));
    await a.disconnect();

    const late = await joined(await instance(), slug);

    expect(noteTexts(late.doc)).toEqual(['one', 'three', 'two']);
  });

  it('a client offline during edits catches up on reconnect, with no duplicates (RT-08)', async () => {
    const { id, slug } = await board();
    const [first, second] = [await instance(), await instance()];
    const a = await joined(first, slug);
    const b = await joined(second, slug);
    addNote(a.doc, 'before');
    await b.until(() => noteTexts(b.doc).includes('before'));

    await b.disconnect();
    for (const text of ['while-away-1', 'while-away-2']) addNote(a.doc, text);
    addNote(b.doc, 'offline-edit');
    await vi.waitFor(async () => expect(await storedRows(id)).toBe(3));

    await b.connect(`${second.url}/api/sync/${slug}`);

    const all = ['before', 'offline-edit', 'while-away-1', 'while-away-2'];
    await b.until(() => noteTexts(b.doc).length === 4);
    await a.until(() => noteTexts(a.doc).length === 4);
    expect(noteTexts(b.doc)).toEqual(all);
    expect(noteTexts(a.doc)).toEqual(all);
    expect(getObjectsMap(b.doc).size).toBe(4);
    await vi.waitFor(async () => expect(await storedRows(id)).toBe(4));

    // Reconnecting with nothing new stores nothing and duplicates nothing.
    await a.disconnect();
    await a.connect(`${first.url}/api/sync/${slug}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await storedRows(id)).toBe(4);
    expect(await storedTexts(id)).toEqual(all);
  });

  it('stores a note created and edited before the first sync, the offline-cache path (RT-08)', async () => {
    const { id, slug } = await board();
    const events: Record<string, unknown>[] = [];
    const server = await instance({ log: (e) => events.push(e) });
    const offline = client();
    const note = addNote(offline.doc, 'drafted offline');
    updateObject(offline.doc, note, { x: 320 });
    getObjectText(offline.doc, note)?.insert(0, 'edited, ');

    await offline.connect(`${server.url}/api/sync/${slug}`);
    const other = await joined(await instance(), slug);

    await other.until(() => noteTexts(other.doc).includes('edited, drafted offline'));
    expect(getObjectsMap(other.doc).get(note)?.get('x')).toBe(320);
    await vi.waitFor(async () =>
      expect(await storedTexts(id)).toEqual(['edited, drafted offline']),
    );
    expect(offline.ws?.readyState).toBe(WebSocket.OPEN);
    expect(events.filter((e) => e.event === 'update_resync')).toEqual([]);
  });

  it('survives a gateway restart mid-session: clients reconnect and nothing is lost (AC-09)', async () => {
    const { id, slug } = await board();
    const before = await instance();
    const a = await joined(before, slug);
    const b = await joined(before, slug);
    addNote(a.doc, 'before restart');
    await b.until(() => noteTexts(b.doc).includes('before restart'));

    await before.close();
    await a.until(() => a.ws === null);
    await b.until(() => b.ws === null);
    addNote(a.doc, 'while down');

    const after = await instance();
    await a.connect(`${after.url}/api/sync/${slug}`);
    await b.connect(`${after.url}/api/sync/${slug}`);
    addNote(b.doc, 'after restart');

    const all = ['after restart', 'before restart', 'while down'];
    await a.until(() => noteTexts(a.doc).length === 3);
    await b.until(() => noteTexts(b.doc).length === 3);
    expect(noteTexts(a.doc)).toEqual(all);
    expect(noteTexts(b.doc)).toEqual(all);
    await vi.waitFor(async () => expect(await storedTexts(id)).toEqual(all));
  });

  it('never stores presence: only doc edits reach board_updates (PRD 4.4, T21)', async () => {
    const { id, slug } = await board();
    const [first, second] = [await instance(), await instance()];
    const a = await joined(first, slug);
    const b = await joined(second, slug);
    const marker = `presence-${randomUUID().slice(0, 8)}`;
    const presence = {
      participantId: marker,
      name: marker,
      color: '#4D7958',
      cursor: { x: 12.5, y: -40 },
      selection: [marker],
      editing: marker,
      drawing: { points: [0, 0, 10, 10], color: 'ink', width: 3 },
    };
    for (let step = 0; step < 5; step++) {
      a.awareness.setLocalState({ ...presence, cursor: { x: step, y: step } });
      await b.until(() => b.awareness.getStates().get(a.doc.clientID)?.cursor?.x === step);
    }
    addNote(a.doc, 'the only edit');
    await vi.waitFor(async () => expect(await storedTexts(id)).toEqual(['the only edit']));
    a.awareness.setLocalState(null);
    await b.until(() => !b.awareness.getStates().has(a.doc.clientID));

    const rows = await handle.db
      .select({ update: boardUpdates.update })
      .from(boardUpdates)
      .where(eq(boardUpdates.boardId, id));
    expect(rows).toHaveLength(1);
    const snapshots = await handle.db
      .select({ state: boardSnapshots.state })
      .from(boardSnapshots)
      .where(eq(boardSnapshots.boardId, id));
    for (const bytes of [...rows.map((r) => r.update), ...snapshots.map((s) => s.state)]) {
      expect(Buffer.from(bytes).includes(marker)).toBe(false);
    }
  });

  it('compacts into a snapshot after N updates without changing the board (ADR-004)', async () => {
    const { id, slug } = await board();
    const background: Promise<unknown>[] = [];
    const server = await instance({ compactAfter: 5, waitUntil: (p) => void background.push(p) });
    const a = await joined(server, slug);

    for (let i = 0; i < 6; i++) addNote(a.doc, `n${i}`);

    await vi.waitFor(() => expect(background.length).toBeGreaterThan(0));
    await Promise.all(background);
    const [snapshot] = await handle.db
      .select()
      .from(boardSnapshots)
      .where(eq(boardSnapshots.boardId, id));
    expect(snapshot).toBeDefined();
    await vi.waitFor(async () => expect(await storedTexts(id)).toEqual(noteTexts(a.doc)));
    expect(noteTexts(a.doc)).toHaveLength(6);
  });

  it('delivers updates to a client on another instance in < 200 ms at P95', async () => {
    const { slug } = await board();
    const [first, second] = [await instance(), await instance()];
    const a = await joined(first, slug);
    const b = await joined(second, slug);
    const sentAt = new Map<string, number>();
    const latencies: number[] = [];
    getObjectsMap(b.doc).observe((event) => {
      const now = performance.now();
      for (const key of event.keysChanged) {
        const started = sentAt.get(key);
        if (started !== undefined) latencies.push(now - started);
      }
    });

    const samples = 100;
    for (let i = 0; i < samples; i++) {
      const started = performance.now();
      const key = addNote(a.doc, `p${i}`);
      sentAt.set(key, started);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await b.until(() => latencies.length === samples);

    const sorted = [...latencies].sort((x, y) => x - y);
    const p95 = sorted[Math.ceil(samples * 0.95) - 1] ?? Infinity;
    console.log(JSON.stringify({ event: 'sync_latency_p95', p95_ms: Math.round(p95 * 10) / 10 }));
    expect(p95).toBeLessThan(200);
  });
});
