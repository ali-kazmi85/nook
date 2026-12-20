import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import * as Y from 'yjs';
import { createDb, type DbHandle } from './client';
import { applies, CorruptSnapshotError } from './merge';
import { appendUpdate, compact, createBoardIfAbsent, loadBoardState } from './repository';
import { boardSnapshots, boardUpdates } from './schema';
import { testDatabaseUrl } from './test-database';
import { addNote, noteTexts } from '../test/board';
import { unappliableNote } from '../test/corrupt-updates';
import { serveGateway, type TestServer } from '../test/ws';
import { YClient } from '../test/yclient';
import { compactIdleBoards } from '../cron/compact-idle';
import { createMemoryBus } from '../sync/bus';
import { createSyncGateway } from '../sync/gateway';
import { createDbStore } from '../sync/store';

vi.mock('yjs', async (importOriginal) => {
  const yjs = await importOriginal<typeof import('yjs')>();
  return { ...yjs, mergeUpdates: vi.fn(yjs.mergeUpdates) };
});

const databaseUrl = testDatabaseUrl();
const realMerge = (await vi.importActual<typeof import('yjs')>('yjs')).mergeUpdates;

const sameBytes = (a: Uint8Array, b: Uint8Array) => Buffer.from(a).equals(Buffer.from(b));

/** Stored rows that parse but fail to apply, or make a merge throw (#145), on Postgres. */
describe.skipIf(!databaseUrl)('compaction and loads check the merged state applies (#145)', () => {
  let handle: DbHandle;

  beforeAll(() => {
    handle = createDb(databaseUrl as string);
  });

  afterAll(async () => {
    await handle.close();
  });

  afterEach(() => {
    vi.mocked(Y.mergeUpdates).mockImplementation(realMerge);
  });

  /** A board edited by one doc; `note` appends one note as one row; `bad` a row that won't apply. */
  async function board() {
    const slug = `apply-${randomUUID()}`;
    const { board } = await createBoardIfAbsent(handle.db, slug, slug);
    const doc = new Y.Doc();
    const note = async (text: string) => {
      const before = Y.encodeStateVector(doc);
      addNote(doc, text);
      return appendUpdate(handle.db, board.id, Y.encodeStateAsUpdate(doc, before));
    };
    const notes = async (prefix: string, n: number) => {
      for (let i = 0; i < n; i++) await note(`${prefix}${i}`);
    };
    const bad = (text = 'bad') =>
      appendUpdate(handle.db, board.id, unappliableNote(Y.encodeStateAsUpdate(doc), text));
    return { id: board.id, slug, doc, note, notes, bad };
  }

  async function snapshotOf(boardId: string) {
    const [row] = await handle.db
      .select()
      .from(boardSnapshots)
      .where(eq(boardSnapshots.boardId, boardId));
    return row;
  }

  async function storedSeqs(boardId: string): Promise<number[]> {
    const rows = await handle.db
      .select({ seq: boardUpdates.seq })
      .from(boardUpdates)
      .where(eq(boardUpdates.boardId, boardId));
    return rows.map((r) => r.seq).sort((a, b) => a - b);
  }

  async function setSnapshot(boardId: string, values: Partial<typeof boardSnapshots.$inferInsert>) {
    await handle.db.update(boardSnapshots).set(values).where(eq(boardSnapshots.boardId, boardId));
  }

  async function stored(boardId: string) {
    return { snapshot: await snapshotOf(boardId), seqs: await storedSeqs(boardId) };
  }

  async function loadedTexts(boardId: string): Promise<string[]> {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, (await loadBoardState(handle.db, boardId)).update);
    return noteTexts(doc);
  }

  /** The stored snapshot as note texts; throws if it doesn't apply. */
  async function snapshotTexts(boardId: string): Promise<string[]> {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, (await snapshotOf(boardId))?.state as Uint8Array);
    return noteTexts(doc);
  }

  /** Two compactions, then a tail: a snapshot, its previous generation, rows between them. */
  async function twoGenerations() {
    const b = await board();
    await b.notes('first', 3);
    await compact(handle.db, b.id);
    await b.notes('second', 3);
    await compact(handle.db, b.id);
    const snapshot = await snapshotOf(b.id);
    await b.notes('tail', 2);
    return { ...b, snapshot };
  }

  it('AC1: a load and a compaction skip a row that parses but fails to apply, and keep it for good', async () => {
    const b = await board();
    await b.notes('a', 2);
    const bad = await b.bad();
    await b.notes('b', 2);

    const load = await loadBoardState(handle.db, b.id);
    expect(load.corrupt).toEqual([bad]);
    expect(applies(load.update)).toBe(true);
    expect(await loadedTexts(b.id)).toEqual(noteTexts(b.doc));

    await expect(compact(handle.db, b.id)).resolves.toMatchObject({ rows: 5, corrupt: [bad] });
    expect(await snapshotTexts(b.id)).toEqual(noteTexts(b.doc));
    // Two more compactions: the first deletes the first generation's rows, but not this one.
    for (const prefix of ['c', 'd']) {
      await b.notes(prefix, 2);
      await compact(handle.db, b.id);
    }
    expect(await storedSeqs(b.id)).toContain(bad);
    expect((await storedSeqs(b.id))[0]).toBe(bad);
    expect(await snapshotTexts(b.id)).toEqual(noteTexts(b.doc));
    expect(await loadedTexts(b.id)).toEqual(noteTexts(b.doc));
  });

  it('AC2: a load and a compaction skip a row whose merge throws', async () => {
    const b = await board();
    await b.notes('a', 2);
    const poison = new Y.Doc();
    addNote(poison, 'poison');
    const poisonUpdate = Y.encodeStateAsUpdate(poison);
    const seq = await appendUpdate(handle.db, b.id, poisonUpdate);
    await b.notes('b', 2);
    vi.mocked(Y.mergeUpdates).mockImplementation((inputs) => {
      if (inputs.length > 1 && inputs.some((u) => sameBytes(u, poisonUpdate))) {
        throw new Error('merge failed');
      }
      return realMerge(inputs);
    });

    const load = await loadBoardState(handle.db, b.id);
    expect(load.corrupt).toEqual([seq]);
    await expect(compact(handle.db, b.id)).resolves.toMatchObject({ corrupt: [seq] });
    expect(await snapshotTexts(b.id)).toEqual(noteTexts(b.doc));
    expect(await storedSeqs(b.id)).toContain(seq);
  });

  it('AC4: a snapshot that parses but fails to apply loads from the previous generation, and a compaction heals it', async () => {
    const b = await twoGenerations();
    const state = b.snapshot?.state as Uint8Array;
    await setSnapshot(b.id, { state: Y.mergeUpdates([state, unappliableNote(state, 'bad')]) });
    const seqs = await storedSeqs(b.id);

    const load = await loadBoardState(handle.db, b.id);
    expect(load.corruptSnapshot).toBe(b.snapshot?.uptoSeq);
    expect(await loadedTexts(b.id)).toEqual(noteTexts(b.doc));

    await expect(compact(handle.db, b.id)).resolves.toMatchObject({
      corruptSnapshot: b.snapshot?.uptoSeq,
    });
    expect(await storedSeqs(b.id)).toEqual(seqs);
    expect(await snapshotTexts(b.id)).toEqual(noteTexts(b.doc));
    expect((await loadBoardState(handle.db, b.id)).corruptSnapshot).toBeNull();
  });

  it('AC1/AC4: a snapshot that folded in a row that fails to apply is rebuilt without it', async () => {
    // What a compaction before #145 did: fold the row into the snapshot and keep it below.
    const b = await board();
    await b.notes('first', 3);
    await compact(handle.db, b.id);
    await b.note('second0');
    const bad = await b.bad();
    await b.note('second1');
    const folded = (await loadBoardState(handle.db, b.id)).seq;
    const rows = await handle.db
      .select({ update: boardUpdates.update })
      .from(boardUpdates)
      .where(eq(boardUpdates.boardId, b.id))
      .orderBy(boardUpdates.seq);
    const previous = (await snapshotOf(b.id))?.state as Uint8Array;
    await setSnapshot(b.id, {
      state: Y.mergeUpdates([previous, ...rows.slice(3).map((r) => r.update)]),
      uptoSeq: folded,
      previousState: previous,
      previousUptoSeq: (await snapshotOf(b.id))?.uptoSeq,
      previousForSeq: folded,
    });
    expect(applies((await snapshotOf(b.id))?.state as Uint8Array)).toBe(false);

    const load = await loadBoardState(handle.db, b.id);
    expect(load).toMatchObject({ corrupt: [bad], corruptSnapshot: folded });
    expect(await loadedTexts(b.id)).toEqual(noteTexts(b.doc));
    await expect(compact(handle.db, b.id)).resolves.toMatchObject({
      corrupt: [bad],
      corruptSnapshot: folded,
    });
    expect(await snapshotTexts(b.id)).toEqual(noteTexts(b.doc));
    await b.note('third');
    await compact(handle.db, b.id);
    expect(await storedSeqs(b.id)).toContain(bad);
    expect(await loadedTexts(b.id)).toEqual(noteTexts(b.doc));
  });

  it('AC4: with no usable previous generation, a snapshot that fails to apply fails closed', async () => {
    const b = await twoGenerations();
    const state = b.snapshot?.state as Uint8Array;
    // The previous generation parses but fails to apply too.
    const unusable = Y.mergeUpdates([state, unappliableNote(state, 'bad')]);
    await setSnapshot(b.id, { state: unusable, previousState: unusable });
    const before = await stored(b.id);

    await expect(loadBoardState(handle.db, b.id)).rejects.toBeInstanceOf(CorruptSnapshotError);
    await expect(compact(handle.db, b.id)).rejects.toBeInstanceOf(CorruptSnapshotError);
    expect(await stored(b.id)).toEqual(before);
  });

  it('AC4: a previous generation that fails to apply proves nothing, so the rows stay', async () => {
    const b = await twoGenerations();
    const state = b.snapshot?.state as Uint8Array;
    await setSnapshot(b.id, {
      previousState: Y.mergeUpdates([state, unappliableNote(state, 'bad')]),
    });
    const seqs = await storedSeqs(b.id);

    await expect(compact(handle.db, b.id)).resolves.toMatchObject({ corruptSnapshot: null });
    expect(await storedSeqs(b.id)).toEqual(seqs);
    expect(await loadedTexts(b.id)).toEqual(noteTexts(b.doc));
    // The next generation is usable, so a later compaction deletes them.
    await b.note('more');
    await compact(handle.db, b.id);
    expect((await storedSeqs(b.id)).length).toBeLessThan(seqs.length);
    expect(await loadedTexts(b.id)).toEqual(noteTexts(b.doc));
  });

  it('AC5: rows after a skipped row of the same client stay, and integrate when it comes back', async () => {
    const b = await board();
    await b.notes('a', 2);
    // A row of this client whose bytes fail to parse: the next rows wait on it.
    const before = Y.encodeStateVector(b.doc);
    addNote(b.doc, 'gap');
    const gap = Y.encodeStateAsUpdate(b.doc, before);
    const lost = await appendUpdate(handle.db, b.id, gap.slice(0, 3));
    await b.notes('after', 2);

    await expect(compact(handle.db, b.id)).resolves.toMatchObject({ corrupt: [lost] });
    // The snapshot holds the waiting rows; loads serve what integrates (#215).
    expect(await loadedTexts(b.id)).toEqual(['a0', 'a1']);
    // A client sends the missing row again, and it's stored: the waiting rows integrate.
    await appendUpdate(handle.db, b.id, gap);
    expect(await loadedTexts(b.id)).toEqual(noteTexts(b.doc));
    await compact(handle.db, b.id);
    expect(await loadedTexts(b.id)).toEqual(noteTexts(b.doc));
  });

  it('AC6: appends racing compactions and loads lose no valid row, and every load holds the full board, while rows that fail to apply arrive', async () => {
    const b = await board();
    const writers = [new Y.Doc(), new Y.Doc()];
    const expected = new Y.Doc();
    const bad: number[] = [];
    let writing = true;
    let loads = 0;
    let loadsSkipping = 0;
    /** Texts of valid rows whose append has resolved, so every later load must hold them. */
    const committed: string[] = [];
    const reported = new Set<number>();
    const loadErrors: unknown[] = [];
    const compacting = Promise.all(
      [0, 1].map(async () => {
        while (writing) {
          await compact(handle.db, b.id);
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
      }),
    );
    const loading = (async () => {
      while (writing) {
        const before = [...committed];
        try {
          const state = await loadBoardState(handle.db, b.id);
          expect(applies(state.update)).toBe(true);
          const doc = new Y.Doc();
          Y.applyUpdate(doc, state.update);
          expect(noteTexts(doc)).toEqual(expect.arrayContaining(before));
          for (const seq of state.corrupt) reported.add(seq);
          if (state.corrupt.length > 0) loadsSkipping += 1;
          loads += 1;
        } catch (error) {
          loadErrors.push(error);
        }
      }
    })();
    try {
      await Promise.all([
        ...writers.map(async (doc, w) => {
          for (let i = 0; i < 100; i++) {
            const before = Y.encodeStateVector(doc);
            addNote(doc, `w${w}-${i}`, i);
            const update = Y.encodeStateAsUpdate(doc, before);
            Y.applyUpdate(expected, update);
            await appendUpdate(handle.db, b.id, update);
            committed.push(`w${w}-${i}`);
          }
        }),
        (async () => {
          for (let i = 0; i < 10; i++) {
            const state = Y.encodeStateAsUpdate(expected);
            bad.push(await appendUpdate(handle.db, b.id, unappliableNote(state, `bad${i}`)));
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
        })(),
      ]);
    } finally {
      writing = false;
      await Promise.all([compacting, loading]);
    }
    await compact(handle.db, b.id);

    expect(loadErrors).toEqual([]);
    expect(loads).toBeGreaterThan(0);
    expect(loadsSkipping).toBeGreaterThan(0);
    // Loads skip only the rows that fail to apply (a bad row's seq is pushed after its
    // append resolves, so this is checked once every append is done).
    for (const seq of reported) expect(bad).toContain(seq);
    expect(await loadedTexts(b.id)).toEqual(noteTexts(expected));
    expect(await loadedTexts(b.id)).toHaveLength(200);
    expect(await snapshotTexts(b.id)).toEqual(noteTexts(expected));
    const seqs = await storedSeqs(b.id);
    for (const seq of bad) expect(seqs).toContain(seq);
  }, 120_000);

  describe('logging', () => {
    let servers: TestServer[] = [];
    let clients: YClient[] = [];

    afterEach(async () => {
      for (const client of clients) client.destroy();
      await Promise.all(servers.map((server) => server.close()));
      servers = [];
      clients = [];
    });

    it('AC1: the gateway serves the board and logs persist_corrupt; the idle job logs it too', async () => {
      const b = await board();
      await b.note('before');
      const bad = await b.bad();
      await b.note('after');
      const events: Record<string, unknown>[] = [];
      const gateway = createSyncGateway({
        bus: createMemoryBus(),
        store: createDbStore(handle.db),
        log: (event) => events.push(event),
      });
      const server = await serveGateway(gateway);
      servers.push(server);
      const client = new YClient();
      clients.push(client);

      await client.connect(`${server.url}/api/sync/${b.slug}`);

      expect(noteTexts(client.doc)).toEqual(['after', 'before']);
      expect(events).toContainEqual(
        expect.objectContaining({ event: 'persist_corrupt', seq: bad }),
      );
      expect(events.some((e) => e.event === 'board_load_fail')).toBe(false);

      const jobEvents: Record<string, unknown>[] = [];
      const result = await compactIdleBoards(
        { idleBoards: async () => [b.id], compact: (id) => compact(handle.db, id) },
        (event) => jobEvents.push(event),
      );
      expect(result).toMatchObject({ boards: 1, failed: 0 });
      expect(jobEvents).toContainEqual({ event: 'persist_corrupt', board: b.id, seq: bad });
    });
  });
});
