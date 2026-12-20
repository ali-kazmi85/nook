import { randomUUID } from 'node:crypto';
import { deleteObjects, getObjectsMap, getObjectText, updateObject } from '@nook/shared';
import { count, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb, type DbHandle } from '../db/client';
import { appendUpdate, createBoardIfAbsent, loadBoardState } from '../db/repository';
import { boardSnapshots, boardUpdates, boards } from '../db/schema';
import { testDatabaseUrl } from '../db/test-database';
import { addNote, noteTexts } from '../test/board';
import { localRedisUrl } from '../test/redis';
import { serveGateway, type TestServer } from '../test/ws';
import { YClient } from '../test/yclient';
import { Redis } from 'ioredis';
import { compactIdleBoards, createDbIdleCompactor } from '../cron/compact-idle';
import { createRedisBus, createRedisBusFromClients, type Bus } from './bus';
import { createSyncGateway, type GatewayOptions } from './gateway';
import { createDbStore, type BoardStore } from './store';
import WebSocket from 'ws';
import * as Y from 'yjs';

const databaseUrl = testDatabaseUrl();
const redisUrl = localRedisUrl();
/** Cross-instance delivery budget at P95 (#141). */
const P95_BUDGET_MS = 200;

/**
 * The realtime acceptance criteria of #19 against real Postgres and Redis (CI's
 * service containers, or local Docker): every gateway instance has its own Redis
 * connections, like separate Vercel function instances.
 */
/**
 * How long a `vi.waitFor` here waits for the gateways, Postgres and Redis to get where
 * the test expects: well under a second alone, but past `vi.waitFor`'s 1 s default when
 * other test runs share the machine (#205). Each wait ends as soon as its check passes.
 */
const SETTLED = { timeout: 5_000 };
/** The tests' own timeout, past Vitest's 5 s default, with room for those waits. */
const ROOM = { timeout: 30_000 };

describe.skipIf(!databaseUrl || !redisUrl)('realtime gateway on Postgres + Redis', ROOM, () => {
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
    const bus = options.bus ?? createRedisBus(redisUrl ?? '');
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
    await vi.waitFor(async () => expect(await storedTexts(id)).toEqual(all), SETTLED);
  });

  it('a late joiner on a fresh instance receives the full state from Postgres (RT-02)', async () => {
    const { id, slug } = await board();
    const first = await instance();
    const a = await joined(first, slug);
    for (const text of ['one', 'two', 'three']) addNote(a.doc, text);
    await vi.waitFor(async () => expect(await storedRows(id)).toBe(3), SETTLED);
    await a.disconnect();

    const late = await joined(await instance(), slug);

    expect(noteTexts(late.doc)).toEqual(['one', 'three', 'two']);
  });

  it('a lone instance skips Redis PUBLISH until a second instance joins the board (#36)', async () => {
    const { slug } = await board();
    let published = 0;
    const events: Record<string, unknown>[] = [];
    const first = await instance({ log: (event) => events.push(event) });
    const bus = buses[0];
    if (!bus) throw new Error('no bus');
    const publish = bus.publish.bind(bus);
    bus.publish = (channel, message) => {
      published += 1;
      return publish(channel, message);
    };
    const a = await joined(first, slug);
    await vi.waitFor(
      () => expect(events).toContainEqual(expect.objectContaining({ alone: true })),
      SETTLED,
    );
    const before = published;

    addNote(a.doc, 'while alone');
    a.awareness.setLocalState({ name: 'Ada' });
    await vi.waitFor(
      () => expect(events.some((e) => e.event === 'doc_update')).toBe(true),
      SETTLED,
    );
    expect(published).toBe(before);

    const b = await joined(await instance(), slug);
    await b.until(() => noteTexts(b.doc).includes('while alone'));
    await b.until(() => b.awareness.getStates().get(a.doc.clientID)?.name === 'Ada');
    addNote(a.doc, 'after join');
    await b.until(() => noteTexts(b.doc).includes('after join'));
    expect(published).toBeGreaterThan(before);
  });

  it("a peer whose subscriber was killed mid-session converges on the lone instance's next probe (#36)", async () => {
    const { slug } = await board();
    const first = await instance({ aloneProbeMs: 300 });
    const subscriber = new Redis(redisUrl ?? '');
    const subscriberId = await subscriber.client('ID');
    const bus = createRedisBusFromClients(new Redis(redisUrl ?? ''), subscriber);
    const second = await instance({ bus, aloneProbeMs: 300 });
    const admin = new Redis(redisUrl ?? '');
    try {
      const a = await joined(first, slug);
      const b = await joined(second, slug);
      addNote(a.doc, 'seed');
      await b.until(() => noteTexts(b.doc).includes('seed'));

      // k-0 is PUBLISHed while the second instance's subscriber is down, so Redis counts 1.
      await admin.call('CLIENT', 'KILL', 'ID', String(subscriberId));
      for (let i = 0; i < 6; i++) addNote(a.doc, `k-${i}`);
      // A probe goes out with the next frame after the interval.
      await new Promise((resolve) => setTimeout(resolve, 400));
      addNote(a.doc, 'k-6');

      await b.until(() => noteTexts(b.doc).length === 8, 5_000);
      expect(noteTexts(b.doc)).toEqual(noteTexts(a.doc));
    } finally {
      admin.disconnect();
    }
  }, 15_000);

  it("recovers edits published while its subscriber reconnected, after the publisher's room closed (#90)", async () => {
    const { id, slug } = await board();
    const first = await instance();
    // Reconnects 500 ms after a drop, so the edits below land in the gap.
    const subscriber = new Redis(redisUrl ?? '', { retryStrategy: () => 500 });
    const subscriberId = await subscriber.client('ID');
    const events: Record<string, unknown>[] = [];
    const bus = createRedisBusFromClients(new Redis(redisUrl ?? ''), subscriber);
    const second = await instance({ bus, log: (event) => events.push(event) });
    const admin = new Redis(redisUrl ?? '');
    try {
      const a = await joined(first, slug);
      const b = await joined(second, slug);
      addNote(a.doc, 'seed');
      await b.until(() => noteTexts(b.doc).includes('seed'));

      await admin.call('CLIENT', 'KILL', 'ID', String(subscriberId));
      for (const text of ['gap-1', 'gap-2']) addNote(a.doc, text);
      await vi.waitFor(async () => expect(await storedRows(id)).toBe(3), SETTLED);
      // No catch-up can come from the first instance: its room closes with its last socket.
      await a.disconnect();

      await b.until(() => noteTexts(b.doc).length === 3, 5_000);
      expect(noteTexts(b.doc)).toEqual(['gap-1', 'gap-2', 'seed']);
      expect(events).toContainEqual(expect.objectContaining({ event: 'bus_resubscribed' }));
    } finally {
      admin.disconnect();
    }
  }, 15_000);

  it('converges doc and presence across instances after Redis drops every connection (#90)', async () => {
    const { id, slug } = await board();
    const connections: Redis[] = [];
    const fresh = () => {
      const redis = new Redis(redisUrl ?? '', { retryStrategy: () => 300 });
      connections.push(redis);
      return redis;
    };
    const logs: Record<string, unknown>[][] = [[], []];
    const [first, second] = await Promise.all(
      logs.map((events) =>
        instance({
          bus: createRedisBusFromClients(fresh(), fresh()),
          log: (event) => events.push(event),
        }),
      ),
    );
    if (!first || !second) throw new Error('no instances');
    // Asked before any room subscribes: a connection in subscriber mode can't run CLIENT ID.
    const ids = await Promise.all(connections.map((redis) => redis.client('ID')));
    const admin = new Redis(redisUrl ?? '');
    const bystander = new Redis(redisUrl ?? '');
    const bystanderId = await bystander.client('ID');
    try {
      const a = await joined(first, slug);
      const b = await joined(second, slug);
      addNote(a.doc, 'before');
      await b.until(() => noteTexts(b.doc).includes('before'));

      // Like a Redis restart: both instances' subscriber and publisher connections drop at
      // once. Only theirs: test files running beside this one share the Redis (#205).
      const kill = admin.multi();
      for (const clientId of ids) kill.call('CLIENT', 'KILL', 'ID', String(clientId));
      expect(await kill.exec()).toEqual(ids.map(() => [null, 1]));
      // Still the same connection: a dropped one would have reconnected under a new id.
      expect(await bystander.client('ID')).toBe(bystanderId);
      addNote(a.doc, 'from a');
      addNote(b.doc, 'from b');
      a.awareness.setLocalState({ name: 'Ada' });
      b.awareness.setLocalState({ name: 'Bo' });

      const all = ['before', 'from a', 'from b'];
      await a.until(() => noteTexts(a.doc).length === 3, 5_000);
      await b.until(() => noteTexts(b.doc).length === 3, 5_000);
      expect(noteTexts(a.doc)).toEqual(all);
      expect(noteTexts(b.doc)).toEqual(all);
      await a.until(() => a.awareness.getStates().get(b.doc.clientID)?.name === 'Bo', 5_000);
      await b.until(() => b.awareness.getStates().get(a.doc.clientID)?.name === 'Ada', 5_000);
      await vi.waitFor(async () => expect(await storedTexts(id)).toEqual(all), SETTLED);
      // The new signal fired on both instances (#90), not only the #36 catch-up.
      for (const events of logs) {
        expect(events).toContainEqual(expect.objectContaining({ event: 'bus_resubscribed' }));
      }
    } finally {
      admin.disconnect();
      bystander.disconnect();
    }
  }, 15_000);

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
    await vi.waitFor(async () => expect(await storedRows(id)).toBe(3), SETTLED);

    await b.connect(`${second.url}/api/sync/${slug}`);

    const all = ['before', 'offline-edit', 'while-away-1', 'while-away-2'];
    await b.until(() => noteTexts(b.doc).length === 4);
    await a.until(() => noteTexts(a.doc).length === 4);
    expect(noteTexts(b.doc)).toEqual(all);
    expect(noteTexts(a.doc)).toEqual(all);
    expect(getObjectsMap(b.doc).size).toBe(4);
    await vi.waitFor(async () => expect(await storedRows(id)).toBe(4), SETTLED);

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
    await vi.waitFor(
      async () => expect(await storedTexts(id)).toEqual(['edited, drafted offline']),
      SETTLED,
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
    await vi.waitFor(async () => expect(await storedTexts(id)).toEqual(all), SETTLED);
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
    await vi.waitFor(async () => expect(await storedTexts(id)).toEqual(['the only edit']), SETTLED);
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

    await vi.waitFor(() => expect(background.length).toBeGreaterThan(0), SETTLED);
    await Promise.all(background);
    const [snapshot] = await handle.db
      .select()
      .from(boardSnapshots)
      .where(eq(boardSnapshots.boardId, id));
    expect(snapshot).toBeDefined();
    await vi.waitFor(async () => expect(await storedTexts(id)).toEqual(noteTexts(a.doc)), SETTLED);
    expect(noteTexts(a.doc)).toHaveLength(6);
  });

  /** Everything on the board, as plain values: objects with their text, and the doc's clocks. */
  function boardContent(doc: Y.Doc) {
    const objects = Object.fromEntries(
      [...getObjectsMap(doc).entries()].map(([id, map]) => [
        id,
        { ...map.toJSON(), text: getObjectText(doc, id)?.toString() },
      ]),
    );
    return { objects, stateVector: Array.from(Y.encodeStateVector(doc)) };
  }

  async function storedContent(boardId: string) {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, (await loadBoardState(handle.db, boardId)).update);
    return boardContent(doc);
  }

  /** Waits until both clients and the store hold the same content, and returns it. */
  async function settled(boardId: string, a: YClient, b: YClient) {
    await vi.waitFor(() => expect(boardContent(b.doc)).toEqual(boardContent(a.doc)), SETTLED);
    const content = boardContent(a.doc);
    await vi.waitFor(async () => expect(await storedContent(boardId)).toEqual(content), SETTLED);
    return content;
  }

  /** Creates notes on two clients, then modifies them: moves, recolors, retypes, deletes. */
  async function createAndModify(boardId: string, a: YClient, b: YClient) {
    const notes = ['one', 'two', 'three'].map((text, i) => addNote(a.doc, text, i * 50));
    notes.push(addNote(b.doc, 'four'));
    await a.until(() => noteTexts(a.doc).length === 4);
    await b.until(() => noteTexts(b.doc).length === 4);
    updateObject(a.doc, notes[0] as string, { x: 400, color: 'sage' });
    getObjectText(b.doc, notes[3] as string)?.insert(4, ', edited');
    deleteObjects(a.doc, [notes[1] as string]);
    await settled(boardId, a, b);
    return notes;
  }

  async function snapshotOf(boardId: string) {
    const [row] = await handle.db
      .select()
      .from(boardSnapshots)
      .where(eq(boardSnapshots.boardId, boardId));
    return row;
  }

  it('AC-06: a new user restores identical content after all leave, across a gateway compaction (#23)', async () => {
    const { id, slug } = await board();
    const background: Promise<unknown>[] = [];
    const server = await instance({ compactAfter: 5, waitUntil: (p) => void background.push(p) });
    const a = await joined(server, slug);
    const b = await joined(server, slug);

    const notes = await createAndModify(id, a, b);
    await vi.waitFor(() => expect(background.length).toBeGreaterThan(0), SETTLED);
    await Promise.all(background);
    // Edits after the compaction land in the tail, on top of the snapshot.
    updateObject(b.doc, notes[2] as string, { y: 250 });
    addNote(a.doc, 'after compaction');
    const expected = await settled(id, a, b);
    expect((await snapshotOf(id))?.uptoSeq).toBeGreaterThan(0);
    expect((await loadBoardState(handle.db, id)).tail).toBeGreaterThan(0);

    await a.disconnect();
    await b.disconnect();
    await server.close();

    const late = await joined(await instance(), slug);
    expect(boardContent(late.doc)).toEqual(expected);
    expect(noteTexts(late.doc)).toEqual(['after compaction', 'four, edited', 'one', 'three']);
  });

  it('AC-06: a new user restores identical content after the daily idle compaction (#23)', async () => {
    const { id, slug } = await board();
    const server = await instance();
    const a = await joined(server, slug);
    const b = await joined(server, slug);
    await createAndModify(id, a, b);
    const expected = boardContent(a.doc);
    await a.disconnect();
    await b.disconnect();
    await server.close();

    await handle.db
      .update(boards)
      .set({ updatedAt: new Date(Date.now() - 2 * 3_600_000) })
      .where(eq(boards.id, id));
    // The job's real query and compaction, limited to this board: other test files'
    // boards share the database.
    const compactor = createDbIdleCompactor(handle.db);
    const result = await compactIdleBoards(
      {
        ...compactor,
        idleBoards: async (idleForMs, limit) =>
          (await compactor.idleBoards(idleForMs, limit)).filter((board) => board === id),
      },
      () => undefined,
      { maxBoards: 100_000 },
    );
    expect(result).toMatchObject({ boards: 1, failed: 0 });
    expect(result.rows).toBeGreaterThan(0);
    // The rows stay for one more cycle, behind the previous generation (#143).
    expect(await storedRows(id)).toBe(result.rows);
    expect((await snapshotOf(id))?.uptoSeq).toBeGreaterThan(0);

    const late = await joined(await instance(), slug);
    expect(boardContent(late.doc)).toEqual(expected);
  });

  it('loads a board past a corrupt stored update and logs persist_corrupt (#23)', async () => {
    const { id, slug } = await board();
    const first = await instance();
    const a = await joined(first, slug);
    addNote(a.doc, 'before');
    await vi.waitFor(async () => expect(await storedRows(id)).toBe(1), SETTLED);
    const corrupt = await appendUpdate(handle.db, id, new Uint8Array([0xff, 0xff, 0xff]));
    addNote(a.doc, 'after');
    await vi.waitFor(async () => expect(await storedRows(id)).toBe(3), SETTLED);
    await a.disconnect();
    await first.close();

    const events: Record<string, unknown>[] = [];
    const server = await instance({ log: (e) => events.push(e) });
    const late = client();
    const connecting = late.connect(`${server.url}/api/sync/${slug}`);
    const loads = () => events.filter((e) => String(e.event).startsWith('board_load'));
    await vi.waitFor(() => expect(loads()).not.toEqual([]), SETTLED);

    expect(loads()).toEqual([expect.objectContaining({ event: 'board_load' })]);
    expect(events).toContainEqual(
      expect.objectContaining({ event: 'persist_corrupt', board: id, seq: corrupt }),
    );
    await connecting;
    expect(noteTexts(late.doc)).toEqual(['after', 'before']);
    addNote(late.doc, 'still editable');
    await vi.waitFor(
      async () => expect(await storedTexts(id)).toEqual(['after', 'before', 'still editable']),
      SETTLED,
    );
  });

  it('serves the whole board to clients on two instances when its snapshot is corrupt (#143)', async () => {
    const { id, slug } = await board();
    const background: Promise<unknown>[] = [];
    const first = await instance({ compactAfter: 3, waitUntil: (p) => void background.push(p) });
    const a = await joined(first, slug);
    // Two compactions, one after the other: updates that arrive together are stored
    // together (#141), and a compaction already running doesn't start another.
    for (const [round, texts] of [
      ['one', 'two', 'three'],
      ['four', 'five', 'six', 'seven'],
    ].entries()) {
      for (const text of texts) addNote(a.doc, text);
      await vi.waitFor(() => expect(background.length).toBe(round + 1), SETTLED);
      await Promise.all(background);
    }
    addNote(a.doc, 'tail');
    const expected = await vi.waitFor(async () => {
      const content = await storedContent(id);
      expect(content).toEqual(boardContent(a.doc));
      return content;
    }, SETTLED);
    await a.disconnect();
    await first.close();
    const corruptUpto = (await snapshotOf(id))?.uptoSeq;
    expect((await snapshotOf(id))?.previousUptoSeq).toBeGreaterThan(0);
    await handle.db
      .update(boardSnapshots)
      .set({ state: new Uint8Array([0xde, 0xad, 0xbe, 0xef]) })
      .where(eq(boardSnapshots.boardId, id));

    const events: Record<string, unknown>[] = [];
    const healing: Promise<unknown>[] = [];
    const log = (e: Record<string, unknown>) => events.push(e);
    const [second, third] = [
      await instance({ log, waitUntil: (p) => void healing.push(p) }),
      await instance({ log }),
    ];
    const b = await joined(second, slug);
    const c = await joined(third, slug);

    expect(boardContent(b.doc)).toEqual(expected);
    expect(boardContent(c.doc)).toEqual(expected);
    expect(events).toContainEqual(
      expect.objectContaining({
        event: 'snapshot_corrupt',
        board: id,
        upto_seq: corruptUpto,
        recovered: true,
      }),
    );
    expect(events.some((e) => e.event === 'board_load_fail')).toBe(false);
    // The second instance rewrote the snapshot, so it parses again.
    await vi.waitFor(() => expect(healing.length).toBeGreaterThan(0), SETTLED);
    await Promise.all(healing);
    const healed = await snapshotOf(id);
    expect(() => Y.decodeUpdate(healed?.state as Uint8Array)).not.toThrow();

    // Edits still flow, and a client that reconnects gets everything.
    addNote(b.doc, 'after');
    await c.until(() => noteTexts(c.doc).includes('after'));
    await c.disconnect();
    const again = await joined(third, slug);
    expect(boardContent(again.doc)).toEqual(boardContent(b.doc));
    expect(noteTexts(again.doc)).toHaveLength(9);
  });

  /**
   * 100 updates, 10 ms apart, from a client on one instance to a client on another,
   * through real Postgres and Redis, at P95 (#141). Under ADR-003 an update is relayed
   * only once its append has resolved, and with group commit it waits for at most two
   * appends: the one in flight when it arrives, and its own. So each update's latency is
   * counted beyond exactly those two: its own append (found by its place in the send
   * order, as one sender's updates are stored in order) and the one before it, each only
   * while the update was on its way. That is the store's time, which a loaded machine
   * stretches past the budget on its own: about 110 to 150 ms an append at P95 while two
   * full test runs share it (#205). The rest is counted: a slow or failed PUBLISH (#128),
   * waiting behind more appends than those two (a saturated queue, #141), and the relay
   * and delivery. Not separated: gateways, database client and test share this process,
   * so an event-loop stall while one of those two appends runs counts as store time. With
   * a fast store the two appends take a few ms, and this is the plain delivery latency.
   */
  it(`delivers updates to a client on another instance in < ${P95_BUDGET_MS} ms at P95, beyond at most two store appends`, async () => {
    const { slug } = await board();
    const appends: (Span & { updates: number })[] = [];
    const publishMs: number[] = [];
    const events: Record<string, unknown>[] = [];
    const db = createDbStore(handle.db);
    const store: BoardStore = {
      ...db,
      append: async (...args) => {
        const span = {
          start: performance.now(),
          end: Number.POSITIVE_INFINITY,
          updates: args[1].length,
        };
        appends.push(span);
        try {
          return await db.append(...args);
        } finally {
          span.end = performance.now();
        }
      },
    };
    const timedBus = () => {
      const bus = createRedisBus(redisUrl ?? '');
      const publish = bus.publish.bind(bus);
      bus.publish = (...args) => timed(publishMs, () => publish(...args));
      return bus;
    };
    const log = (event: Record<string, unknown>) => {
      if (event.event !== 'doc_update') events.push(event);
    };
    const [first, second] = [
      await instance({ bus: timedBus(), store, log }),
      await instance({ bus: timedBus(), store, log }),
    ];
    const a = await joined(first, slug);
    const b = await joined(second, slug);
    const sentAt = new Map<string, { start: number; index: number }>();
    const deliveries: (Span & { index: number })[] = [];
    getObjectsMap(b.doc).observe((event) => {
      const now = performance.now();
      for (const key of event.keysChanged) {
        const sent = sentAt.get(key);
        if (sent !== undefined) deliveries.push({ ...sent, end: now });
      }
    });

    const samples = 100;
    for (let i = 0; i < samples; i++) {
      const started = performance.now();
      const key = addNote(a.doc, `p${i}`);
      sentAt.set(key, { start: started, index: i });
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await b.until(() => deliveries.length === samples);

    // Each update its own row, so the appends' update counts place every update in one.
    expect(appends.reduce((sum, append) => sum + append.updates, 0)).toBe(samples);
    const latencies = deliveries.map(length);
    const beyond = deliveries.map((d) => length(d) - waitedOnStore(appends, d));
    const appendMs = appends.map(length);
    const p95 = percentile(latencies, 0.95);
    const beyondP95 = percentile(beyond, 0.95);
    console.log(
      JSON.stringify({
        event: 'sync_latency_p95',
        p95_ms: round(p95),
        beyond_appends_p95_ms: round(beyondP95),
      }),
    );
    if (p95 >= P95_BUDGET_MS) {
      console.log(
        JSON.stringify({
          event: 'sync_latency_detail',
          latencies_ms: latencies.map(round),
          beyond_appends_ms: beyond.map(round),
          appends: appendMs.length,
          append_p95_ms: round(percentile(appendMs, 0.95)),
          append_max_ms: round(percentile(appendMs, 1)),
          publish_p95_ms: round(percentile(publishMs, 0.95)),
          publish_max_ms: round(percentile(publishMs, 1)),
          events,
        }),
      );
    }
    expect(beyondP95).toBeLessThan(P95_BUDGET_MS);
  });
});

/** A stretch of time, in `performance.now()` ms. */
interface Span {
  start: number;
  end: number;
}

const length = (span: Span) => span.end - span.start;

/**
 * How long the update sent `index`-th spent in its own append and the one before it,
 * each counted only within `delivery`. `appends` are in the order they started, each
 * with how many updates it stored.
 */
function waitedOnStore(
  appends: readonly (Span & { updates: number })[],
  delivery: Span & { index: number },
): number {
  let stored = 0;
  const own = appends.findIndex((append) => (stored += append.updates) > delivery.index);
  const within = (span: Span | undefined) =>
    span ? Math.max(0, Math.min(span.end, delivery.end) - Math.max(span.start, delivery.start)) : 0;
  return within(appends[own]) + within(appends[own - 1]);
}

async function timed<T>(into: number[], run: () => Promise<T>): Promise<T> {
  const started = performance.now();
  try {
    return await run();
  } finally {
    into.push(performance.now() - started);
  }
}

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((x, y) => x - y);
  return sorted[Math.ceil(sorted.length * p) - 1] ?? Infinity;
}

const round = (ms: number) => Math.round(ms * 10) / 10;
