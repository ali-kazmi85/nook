import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import pg from 'pg';
import * as Y from 'yjs';
import {
  createObject,
  deleteObjects,
  getObjectsSorted,
  META_KEY,
  updateObject,
} from '@nook/shared';
import { createDb, type DbHandle } from './client';
import {
  appendUpdate,
  appendUpdates,
  compact,
  createBoardIfAbsent,
  getBoardBySlug,
  idleBoardsWithTail,
  loadBoardState,
} from './repository';
import { boardSnapshots, boardUpdates, boards } from './schema';
import { testDatabaseUrl } from './test-database';
import { stressCompaction, stressContent } from '../test/compaction-stress';

const databaseUrl = testDatabaseUrl();

/** Records every update a doc emits, the way the gateway receives them. */
function recordingDoc() {
  const doc = new Y.Doc();
  const updates: Uint8Array[] = [];
  doc.on('update', (u: Uint8Array) => updates.push(u));
  return { doc, updates };
}

/** Makes a few edits through the shared doc helpers and returns the surviving object ids. */
function editBoard(doc: Y.Doc): string[] {
  const ids = Array.from({ length: 5 }, (_, i) =>
    createObject(doc, {
      type: 'sticky',
      x: i * 10,
      y: 0,
      w: 200,
      h: 200,
      rotation: 0,
      text: `note ${i}`,
      color: 'butter',
      fontSize: 16,
    }),
  );
  updateObject(doc, ids[1] as string, { x: 999 });
  deleteObjects(doc, [ids[3] as string]);
  doc.getMap(META_KEY).set('title', 'Design Sync');
  return ids.filter((_, i) => i !== 3);
}

/** Board content as plain values (shared types must be read through the getters). */
function contentOf(doc: Y.Doc) {
  return {
    objects: getObjectsSorted(doc),
    meta: doc.getMap(META_KEY).toJSON(),
    scratch: doc.getText('scratch').toString(),
  };
}

function docFrom(update: Uint8Array): Y.Doc {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, update);
  return doc;
}

/**
 * Resolves once some session is waiting for a lock on board_updates. Polls from its own
 * autocommit connection: inside a transaction, Postgres would keep returning the
 * statistics snapshot from the first poll.
 */
async function waitForLockWaiter(): Promise<void> {
  const observer = new pg.Client({ connectionString: databaseUrl });
  await observer.connect();
  try {
    for (let i = 0; i < 500; i++) {
      const { rows } = await observer.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_locks l
         JOIN pg_stat_activity a ON a.pid = l.pid
         WHERE NOT l.granted
           AND l.relation = 'board_updates'::regclass
           AND a.datname = current_database()`,
      );
      if ((rows[0]?.n ?? 0) > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('loader never blocked on board_updates');
  } finally {
    await observer.end();
  }
}

const uniqueSlug = (prefix: string) => `${prefix}-${randomUUID()}`;

/**
 * The start of the one statement an append is (#218): the board row lock, as a CTE the
 * rest of the statement reads.
 */
const APPEND_LOCKS_FIRST =
  /^\s*with locked as materialized \(\s*select id from boards where id = \$1::uuid for update\s*\)/i;

describe.skipIf(!databaseUrl)('board repository (Postgres)', () => {
  let handle: DbHandle;

  beforeAll(() => {
    handle = createDb(databaseUrl as string);
  });

  afterAll(async () => {
    await handle.close();
  });

  /** The board's stored rows, by seq. */
  async function storedSeqs(boardId: string): Promise<number[]> {
    const rows = await handle.db
      .select({ seq: boardUpdates.seq })
      .from(boardUpdates)
      .where(eq(boardUpdates.boardId, boardId));
    return rows.map((r) => r.seq).sort((a, b) => a - b);
  }

  it('getBoardBySlug returns undefined for an unknown slug', async () => {
    expect(await getBoardBySlug(handle.db, uniqueSlug('missing'))).toBeUndefined();
  });

  it('createBoardIfAbsent is idempotent under 20 concurrent calls', async () => {
    const slug = uniqueSlug('race');
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) => createBoardIfAbsent(handle.db, slug, `Race ${i}`)),
    );

    const rows = await handle.db.select().from(boards).where(eq(boards.slug, slug));
    expect(rows).toHaveLength(1);
    expect(results.filter((r) => r.created)).toHaveLength(1);
    expect(new Set(results.map((r) => r.board.id))).toEqual(new Set([rows[0]?.id]));

    const winner = results.find((r) => r.created)?.board.displayName;
    expect(results.every((r) => r.board.displayName === winner)).toBe(true);
    expect((await getBoardBySlug(handle.db, slug))?.id).toBe(rows[0]?.id);
  });

  it('append + load round-trips a Yjs doc', async () => {
    const { board } = await createBoardIfAbsent(handle.db, uniqueSlug('roundtrip'), 'Roundtrip');
    const { doc, updates } = recordingDoc();
    editBoard(doc);

    const seqs: number[] = [];
    for (const u of updates) seqs.push(await appendUpdate(handle.db, board.id, u, 'client-a'));
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));

    const state = await loadBoardState(handle.db, board.id);
    expect(state.seq).toBe(seqs.at(-1));
    expect(state.tail).toBe(updates.length);
    expect(state.tailBytes).toBe(updates.reduce((sum, u) => sum + u.byteLength, 0));
    expect(contentOf(docFrom(state.update))).toEqual(contentOf(doc));
    expect((await getBoardBySlug(handle.db, board.slug))?.lastSeq).toBe(seqs.at(-1));
  });

  it('loads an empty doc for a board with no updates', async () => {
    const { board } = await createBoardIfAbsent(handle.db, uniqueSlug('empty'), 'Empty');
    const state = await loadBoardState(handle.db, board.id);
    expect(state.seq).toBe(0);
    expect(state.tail).toBe(0);
    expect(contentOf(docFrom(state.update))).toEqual(contentOf(new Y.Doc()));
  });

  it('compaction yields an identical doc state; the next one removes the rows it compacted (#143)', async () => {
    const { board } = await createBoardIfAbsent(handle.db, uniqueSlug('compact'), 'Compact');
    const { doc, updates } = recordingDoc();
    editBoard(doc);
    for (const u of updates) await appendUpdate(handle.db, board.id, u);
    const before = await loadBoardState(handle.db, board.id);

    expect(await compact(handle.db, board.id)).toEqual({
      rows: updates.length,
      corrupt: [],
      corruptSnapshot: null,
    });

    const after = await loadBoardState(handle.db, board.id);
    expect(after.seq).toBe(before.seq);
    expect(after.tail).toBe(0);
    expect(after.tailBytes).toBe(0);
    expect(contentOf(docFrom(after.update))).toEqual(contentOf(doc));
    expect(Y.encodeStateVector(docFrom(after.update))).toEqual(Y.encodeStateVector(doc));

    const stored = async () => (await storedSeqs(board.id)).length;
    // Kept for one more cycle, behind the empty previous generation.
    expect(await stored()).toBe(updates.length);
    const [snapshot] = await handle.db
      .select()
      .from(boardSnapshots)
      .where(eq(boardSnapshots.boardId, board.id));
    expect(snapshot?.uptoSeq).toBe(before.seq);
    expect(snapshot?.previousUptoSeq).toBe(0);
    expect(snapshot?.previousForSeq).toBe(before.seq);

    expect((await compact(handle.db, board.id)).rows).toBe(0);
    expect(await stored()).toBe(updates.length);

    doc.getMap(META_KEY).set('title', 'Next');
    const next = await appendUpdate(handle.db, board.id, updates.at(-1) as Uint8Array);
    expect((await compact(handle.db, board.id)).rows).toBe(1);
    expect(await storedSeqs(board.id)).toEqual([next]);
    expect(contentOf(docFrom((await loadBoardState(handle.db, board.id)).update))).toEqual(
      contentOf(doc),
    );
  });

  it('keeps updates appended after a compaction and folds them into the next one', async () => {
    const { board } = await createBoardIfAbsent(handle.db, uniqueSlug('tail'), 'Tail');
    const { doc, updates } = recordingDoc();
    const [firstId] = editBoard(doc);
    for (const u of updates) await appendUpdate(handle.db, board.id, u);
    await compact(handle.db, board.id);

    const later = updates.length;
    doc.getMap(META_KEY).set('title', 'Renamed');
    updateObject(doc, firstId as string, { color: 'sage' });
    for (const u of updates.slice(later)) await appendUpdate(handle.db, board.id, u);

    expect(contentOf(docFrom((await loadBoardState(handle.db, board.id)).update))).toEqual(
      contentOf(doc),
    );
    expect((await compact(handle.db, board.id)).rows).toBe(2);
    expect(contentOf(docFrom((await loadBoardState(handle.db, board.id)).update))).toEqual(
      contentOf(doc),
    );
  });

  /**
   * Each writer's updates are stored in the order it made them, as the gateway stores them
   * (one append at a time per board and instance, and stored before relayed, ADR-003), while
   * the writers' appends and two compaction loops race. Appending one writer's updates all at
   * once could store an update before the one it builds on, and a compaction between the
   * two then leaves the first one's content out of loads as expired pending content (#215,
   * which keeps its rows): not a lost update, and nothing the gateway does.
   */
  it('loses no update when appends race with compaction', async () => {
    const { board } = await createBoardIfAbsent(handle.db, uniqueSlug('concurrent'), 'Busy');
    const expected = new Y.Doc();
    const writers = Array.from({ length: 4 }, (_, w) => {
      const { doc, updates } = recordingDoc();
      editBoard(doc);
      const text = doc.getText('scratch');
      for (let i = 0; i < 30; i++) text.insert(text.length, String((w + i) % 10));
      for (const u of updates) Y.applyUpdate(expected, u);
      return updates;
    });

    let appending = true;
    // Compactions that folded rows and finished while appends were still going: the race.
    let foldedDuringAppends = 0;
    const compacting = Promise.all(
      [0, 1].map(async () => {
        while (appending) {
          const { rows } = await compact(handle.db, board.id);
          if (rows > 0 && appending) foldedDuringAppends += 1;
        }
      }),
    );
    try {
      await Promise.all(
        // Two writers append one update at a time, two in batches of three (#141).
        writers.map(async (updates, w) => {
          for (let i = 0; i < updates.length; i += w < 2 ? 1 : 3) {
            if (w < 2) await appendUpdate(handle.db, board.id, updates[i] as Uint8Array);
            else await appendUpdates(handle.db, board.id, updates.slice(i, i + 3));
          }
        }),
      );
    } finally {
      appending = false;
      await compacting;
    }
    await compact(handle.db, board.id);

    expect(foldedDuringAppends).toBeGreaterThan(0);
    const loaded = docFrom((await loadBoardState(handle.db, board.id)).update);
    expect(contentOf(loaded)).toEqual(contentOf(expected));
    expect(Y.encodeStateVector(loaded)).toEqual(Y.encodeStateVector(expected));
  });

  it('loads complete state when a compaction commits between its reads', async () => {
    const { board } = await createBoardIfAbsent(handle.db, uniqueSlug('load-race'), 'Load race');
    const { doc, updates } = recordingDoc();
    editBoard(doc);
    const half = Math.floor(updates.length / 2);
    for (const u of updates.slice(0, half)) await appendUpdate(handle.db, board.id, u);
    await compact(handle.db, board.id);
    for (const u of updates.slice(half)) await appendUpdate(handle.db, board.id, u);

    // A second connection holds board_updates locked, so the loader reads the old
    // snapshot and then blocks on the tail; meanwhile that connection compacts and commits.
    const compactor = new pg.Client({ connectionString: databaseUrl });
    await compactor.connect();
    try {
      await compactor.query('BEGIN');
      await compactor.query('LOCK TABLE board_updates IN ACCESS EXCLUSIVE MODE');
      const loading = loadBoardState(handle.db, board.id);
      await waitForLockWaiter();
      await compactor.query(
        `UPDATE board_snapshots SET state = $2, upto_seq = (SELECT last_seq FROM boards WHERE id = $1)
         WHERE board_id = $1`,
        [board.id, Buffer.from(Y.encodeStateAsUpdate(doc))],
      );
      await compactor.query('DELETE FROM board_updates WHERE board_id = $1', [board.id]);
      await compactor.query('COMMIT');

      expect(contentOf(docFrom((await loading).update))).toEqual(contentOf(doc));
    } finally {
      await compactor.end();
    }
  });

  it('appendUpdate rejects an unknown board', async () => {
    await expect(appendUpdate(handle.db, randomUUID(), new Uint8Array([0, 0]))).rejects.toThrow();
  });
  // 2,000 appends, each waiting on the board row lock behind about 900 compactions of a
  // board that grows to 1,000 notes: about 40 s of Postgres and Yjs work alone, and
  // several times that on a machine shared with other test runs (#205).
  it('loses nothing when 2 writers append 1,000 updates each while compacting (#23)', async () => {
    const { expected, loaded, compactionsDuringWrites } = await stressCompaction(handle.db);

    expect(compactionsDuringWrites).toBeGreaterThan(1);
    expect(stressContent(loaded)).toEqual(stressContent(expected));
    expect(stressContent(loaded).notes).toHaveLength(1_000);
    expect(Y.encodeStateVector(loaded)).toEqual(Y.encodeStateVector(expected));
  }, 300_000);

  it('skips corrupt tail updates on load and compaction, reporting their seqs (#23)', async () => {
    const { board } = await createBoardIfAbsent(handle.db, uniqueSlug('corrupt'), 'Corrupt');
    const { doc, updates } = recordingDoc();
    editBoard(doc);
    const half = Math.floor(updates.length / 2);
    for (const u of updates.slice(0, half)) await appendUpdate(handle.db, board.id, u);
    // Bytes that aren't an update, and a real update from another doc cut short.
    const garbage = await appendUpdate(handle.db, board.id, new Uint8Array([0xde, 0xad, 0xbe]));
    const other = recordingDoc();
    other.doc.getText('scratch').insert(0, 'lost');
    const cut = other.updates[0] as Uint8Array;
    for (const u of updates.slice(half)) await appendUpdate(handle.db, board.id, u);
    const truncated = await appendUpdate(handle.db, board.id, cut.slice(0, cut.length - 2));

    await expect(loadBoardState(handle.db, board.id)).resolves.toMatchObject({
      corrupt: [garbage, truncated],
      seq: truncated,
    });
    const state = await loadBoardState(handle.db, board.id);
    expect(contentOf(docFrom(state.update))).toEqual(contentOf(doc));

    await expect(compact(handle.db, board.id)).resolves.toEqual({
      rows: updates.length + 2,
      corrupt: [garbage, truncated],
      corruptSnapshot: null,
    });
    const after = await loadBoardState(handle.db, board.id);
    expect(after.corrupt).toEqual([]);
    expect(contentOf(docFrom(after.update))).toEqual(contentOf(doc));
    // Every row stays for one more cycle (#143).
    expect(await storedSeqs(board.id)).toHaveLength(updates.length + 2);

    // The next compaction deletes the rows the snapshot now covers, but the corrupt ones
    // stay for inspection, below the snapshot; so does every row after them.
    doc.getMap(META_KEY).set('title', 'Later');
    const later = await appendUpdate(handle.db, board.id, updates.at(-1) as Uint8Array);
    await expect(compact(handle.db, board.id)).resolves.toEqual({
      rows: 1,
      corrupt: [],
      corruptSnapshot: null,
    });
    expect(await storedSeqs(board.id)).toEqual([garbage, truncated, later]);
    // And the one after that only deletes its own range.
    doc.getMap(META_KEY).set('title', 'Latest');
    const latest = await appendUpdate(handle.db, board.id, updates.at(-1) as Uint8Array);
    await compact(handle.db, board.id);
    expect(await storedSeqs(board.id)).toEqual([garbage, truncated, latest]);
    expect(contentOf(docFrom((await loadBoardState(handle.db, board.id)).update))).toEqual(
      contentOf(doc),
    );
  });

  it('a board whose only row is corrupt loads empty, and compaction keeps the row (#23)', async () => {
    const { board } = await createBoardIfAbsent(handle.db, uniqueSlug('lone'), 'Lone');
    const corrupt = await appendUpdate(handle.db, board.id, new Uint8Array(32).fill(0xff));

    await expect(loadBoardState(handle.db, board.id)).resolves.toMatchObject({
      corrupt: [corrupt],
      seq: corrupt,
      tail: 1,
    });
    const state = await loadBoardState(handle.db, board.id);
    expect(contentOf(docFrom(state.update))).toEqual(contentOf(new Y.Doc()));

    await expect(compact(handle.db, board.id)).resolves.toEqual({
      rows: 1,
      corrupt: [corrupt],
      corruptSnapshot: null,
    });
    expect(await storedSeqs(board.id)).toEqual([corrupt]);
    const [snapshot] = await handle.db
      .select()
      .from(boardSnapshots)
      .where(eq(boardSnapshots.boardId, board.id));
    expect(snapshot?.uptoSeq).toBe(corrupt);
    expect(() => Y.decodeUpdate(snapshot?.state as Uint8Array)).not.toThrow();
    await expect(loadBoardState(handle.db, board.id)).resolves.toMatchObject({
      corrupt: [],
      tail: 0,
    });
  });

  it('a snapshot followed by one corrupt row loads the snapshot (#23)', async () => {
    const { board } = await createBoardIfAbsent(handle.db, uniqueSlug('snap-lone'), 'Snap');
    const { doc, updates } = recordingDoc();
    editBoard(doc);
    for (const u of updates) await appendUpdate(handle.db, board.id, u);
    await compact(handle.db, board.id);
    const corrupt = await appendUpdate(handle.db, board.id, new Uint8Array([0xde, 0xad]));

    await expect(loadBoardState(handle.db, board.id)).resolves.toMatchObject({
      corrupt: [corrupt],
      tail: 1,
    });
    expect(contentOf(docFrom((await loadBoardState(handle.db, board.id)).update))).toEqual(
      contentOf(doc),
    );
    await expect(compact(handle.db, board.id)).resolves.toEqual({
      rows: 1,
      corrupt: [corrupt],
      corruptSnapshot: null,
    });
    expect(await storedSeqs(board.id)).toEqual([corrupt]);
    expect(contentOf(docFrom((await loadBoardState(handle.db, board.id)).update))).toEqual(
      contentOf(doc),
    );
  });

  it('skips a corrupt row in the middle of the tail and keeps the rows after it (#23)', async () => {
    const { board } = await createBoardIfAbsent(handle.db, uniqueSlug('mid'), 'Mid');
    const { doc, updates } = recordingDoc();
    editBoard(doc);
    const [first, ...rest] = updates;
    await appendUpdate(handle.db, board.id, first as Uint8Array);
    const corrupt = await appendUpdate(handle.db, board.id, new Uint8Array(32).fill(0xff));
    for (const u of rest) await appendUpdate(handle.db, board.id, u);

    await expect(loadBoardState(handle.db, board.id)).resolves.toMatchObject({
      corrupt: [corrupt],
      tail: updates.length + 1,
    });
    const state = await loadBoardState(handle.db, board.id);
    expect(contentOf(docFrom(state.update))).toEqual(contentOf(doc));
  });

  /**
   * Holds the board row lock from another session while `run` starts, and returns the
   * statement that ends up waiting on it. Inserts and updates that reference the board
   * would wait too (foreign keys take a share lock on it), so the test checks that the
   * statement waiting is the `SELECT … FOR UPDATE` itself. Once it waits, the holder takes
   * a seq (`heldSeq`): a statement that took its seqs before waiting has seqs below it,
   * the race ADR-004 prevents. An append is one statement (#218), so its text only shows
   * which statement waits, and `heldSeq` shows where in it.
   */
  async function waiterOnRowLock<T>(boardId: string, run: () => Promise<T>) {
    const holder = new pg.Client({ connectionString: databaseUrl });
    const observer = new pg.Client({ connectionString: databaseUrl });
    await Promise.all([holder.connect(), observer.connect()]);
    try {
      await holder.query('BEGIN');
      const { rows } = await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      await holder.query('SELECT id FROM boards WHERE id = $1 FOR UPDATE', [boardId]);
      const pending = run();
      let waiting = '';
      for (let i = 0; i < 500 && !waiting; i++) {
        // `query` comes from a snapshot of the session's status, taken before the lock
        // check: on a busy machine the snapshot can still show the session idle after its
        // BEGIN while the lock check already finds it waiting (#205). Only a session the
        // snapshot shows running a statement can name the one that waits.
        const blocked = await observer.query<{ query: string }>(
          `SELECT query FROM pg_stat_activity
           WHERE $1 = ANY(pg_blocking_pids(pid)) AND state = 'active' AND query !~* '^\\s*begin'`,
          [rows[0]?.pid],
        );
        waiting = blocked.rows[0]?.query ?? '';
        if (!waiting) await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const held = await holder.query<{ seq: string }>(
        `SELECT nextval(pg_get_serial_sequence('board_updates', 'seq')) AS seq`,
      );
      await holder.query('COMMIT');
      return { waiting, heldSeq: Number(held.rows[0]?.seq), result: await pending };
    } finally {
      await Promise.all([holder.end(), observer.end()]);
    }
  }

  it('appendUpdate waits for the board row lock (ADR-004)', async () => {
    const { board } = await createBoardIfAbsent(handle.db, uniqueSlug('append-lock'), 'Lock');
    const { doc, updates } = recordingDoc();
    editBoard(doc);

    const { waiting, heldSeq, result } = await waiterOnRowLock(board.id, () =>
      appendUpdate(handle.db, board.id, updates[0] as Uint8Array),
    );

    expect(waiting).toMatch(APPEND_LOCKS_FIRST);
    expect(result).toBeGreaterThan(heldSeq);
  });

  it('appendUpdates waits for the board row lock (ADR-004, #141)', async () => {
    const { board } = await createBoardIfAbsent(handle.db, uniqueSlug('batch-lock'), 'Lock');
    const { doc, updates } = recordingDoc();
    editBoard(doc);

    const { waiting, heldSeq, result } = await waiterOnRowLock(board.id, () =>
      appendUpdates(handle.db, board.id, updates),
    );

    expect(waiting).toMatch(APPEND_LOCKS_FIRST);
    expect(result).toHaveLength(updates.length);
    expect(Math.min(...result)).toBeGreaterThan(heldSeq);
  });

  it('appendUpdates stores one row per update in one go, and moves last_seq to the last (#141)', async () => {
    const { board } = await createBoardIfAbsent(handle.db, uniqueSlug('batch'), 'Batch');
    const { doc, updates } = recordingDoc();
    editBoard(doc);
    await handle.db
      .update(boards)
      .set({ updatedAt: new Date(Date.now() - 86_400_000) })
      .where(eq(boards.id, board.id));
    const before = Date.now() - 60_000;

    const seqs = await appendUpdates(handle.db, board.id, updates, 'instance-a');

    expect(seqs).toHaveLength(updates.length);
    expect(seqs).toEqual([...seqs].sort((x, y) => x - y));
    const stored = await handle.db
      .select()
      .from(boardUpdates)
      .where(eq(boardUpdates.boardId, board.id))
      .orderBy(boardUpdates.seq);
    expect(stored.map((row) => row.seq)).toEqual(seqs);
    expect(stored.map((row) => Buffer.from(row.update))).toEqual(
      updates.map((u) => Buffer.from(u)),
    );
    expect(stored.every((row) => row.origin === 'instance-a')).toBe(true);
    const after = (await getBoardBySlug(handle.db, board.slug)) as typeof board;
    expect(after.lastSeq).toBe(seqs.at(-1));
    expect(after.updatedAt.getTime()).toBeGreaterThan(before);
    const state = await loadBoardState(handle.db, board.id);
    expect(state.tail).toBe(updates.length);
    expect(contentOf(docFrom(state.update))).toEqual(contentOf(doc));
    // Compaction folds each of them as a row of its own (ADR-004).
    expect((await compact(handle.db, board.id)).rows).toBe(updates.length);
  });

  it('appendUpdates refuses a board that does not exist (#141)', async () => {
    const missing = randomUUID();
    await expect(appendUpdates(handle.db, missing, [new Uint8Array([0, 0])])).rejects.toThrow(
      `board ${missing} not found`,
    );
  });

  it('compact waits for the board row lock (ADR-004)', async () => {
    const { board } = await createBoardIfAbsent(handle.db, uniqueSlug('compact-lock'), 'Lock');
    const { doc, updates } = recordingDoc();
    editBoard(doc);
    for (const u of updates) await appendUpdate(handle.db, board.id, u);

    const { waiting, result } = await waiterOnRowLock(board.id, () => compact(handle.db, board.id));

    expect(waiting).toMatch(/^select .* for update$/i);
    expect(result.rows).toBe(updates.length);
  });

  it('appends advance last_seq and updated_at; compaction changes neither (#23)', async () => {
    const { board } = await createBoardIfAbsent(handle.db, uniqueSlug('meta'), 'Meta');
    const { doc, updates } = recordingDoc();
    editBoard(doc);
    const row = async () => (await getBoardBySlug(handle.db, board.slug)) as typeof board;
    // Timestamps are compared after moving updated_at back a day, so a millisecond
    // clock can't make two writes look simultaneous.
    const backdate = () =>
      handle.db
        .update(boards)
        .set({ updatedAt: new Date(Date.now() - 86_400_000) })
        .where(eq(boards.id, board.id));
    expect((await row()).lastSeq).toBe(0);

    for (const u of updates.slice(0, 2)) {
      await backdate();
      const before = Date.now() - 60_000;
      const seq = await appendUpdate(handle.db, board.id, u);
      const after = await row();
      expect(after.lastSeq).toBe(seq);
      expect(after.updatedAt.getTime()).toBeGreaterThan(before);
    }

    await backdate();
    const appended = await row();
    await compact(handle.db, board.id);
    const compacted = await row();
    expect(compacted.lastSeq).toBe(appended.lastSeq);
    expect(compacted.updatedAt).toEqual(appended.updatedAt);
  });

  it('idleBoardsWithTail lists only idle boards with uncompacted updates, oldest first', async () => {
    const make = async (name: string, appends: number, idleHours: number) => {
      const { board } = await createBoardIfAbsent(handle.db, uniqueSlug(name), name);
      const { doc, updates } = recordingDoc();
      editBoard(doc);
      for (const u of updates.slice(0, appends)) await appendUpdate(handle.db, board.id, u);
      await handle.db
        .update(boards)
        .set({ updatedAt: new Date(Date.now() - idleHours * 3_600_000) })
        .where(eq(boards.id, board.id));
      return board.id;
    };
    const older = await make('idle-older', 3, 50);
    const idle = await make('idle', 3, 49);
    const active = await make('active', 3, 0);
    const untouched = await make('untouched', 0, 48);
    const compacted = await make('compacted', 3, 48);
    await compact(handle.db, compacted);

    const listed = await idleBoardsWithTail(handle.db, 3_600_000, 10_000);
    expect(listed).toContain(older);
    expect(listed.indexOf(older)).toBeLessThan(listed.indexOf(idle));
    for (const id of [active, untouched, compacted]) expect(listed).not.toContain(id);
    expect(await idleBoardsWithTail(handle.db, 3_600_000, 1)).toHaveLength(1);
  });
});
