import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { and, eq, gt, lte, sql } from 'drizzle-orm';
import pg from 'pg';
import * as Y from 'yjs';
import { createDb, type DbHandle } from './client';
import { CorruptSnapshotError } from './merge';
import { appendUpdate, compact, createBoardIfAbsent, loadBoardState } from './repository';
import { boardSnapshots, boardUpdates } from './schema';
import { testDatabaseUrl } from './test-database';
import { addNote, noteTexts } from '../test/board';
import { deleteObjects, getObjectsMap } from '@nook/shared';

const databaseUrl = testDatabaseUrl();
const pgQuery = pg.Client.prototype.query;

/** A real snapshot's bytes, for the truncated shapes. */
function realSnapshot(): Uint8Array {
  const doc = new Y.Doc();
  for (let i = 0; i < 4; i++) addNote(doc, `shape ${i}`, i);
  return Y.encodeStateAsUpdate(doc);
}

/** Snapshot bytes that don't parse as a Yjs update (#143). */
const CORRUPT_SNAPSHOTS: [string, Uint8Array][] = [
  ['0xff bytes', new Uint8Array(32).fill(0xff)],
  ['garbage', new Uint8Array([0xde, 0xad, 0xbe])],
  ['zero-length', new Uint8Array(0)],
  ['truncated by one byte', realSnapshot().slice(0, -1)],
  ['truncated to half', realSnapshot().slice(0, Math.floor(realSnapshot().length / 2))],
  ['cut to its first byte', realSnapshot().slice(0, 1)],
];

/** Tails after the corrupt snapshot: none, valid rows, and valid rows around a corrupt one. */
const TAILS = ['no tail', 'a valid tail', 'a tail with a corrupt row'] as const;

describe.skipIf(!databaseUrl)('corrupt snapshot recovery (#143, Postgres)', () => {
  let handle: DbHandle;

  beforeAll(() => {
    handle = createDb(databaseUrl as string);
  });

  afterAll(async () => {
    await handle.close();
  });

  /** A board edited by one doc; `note` appends one note as one update and returns its seq. */
  async function board() {
    const slug = `recover-${randomUUID()}`;
    const { board } = await createBoardIfAbsent(handle.db, slug, 'Recover');
    const doc = new Y.Doc();
    const note = async (text: string) => {
      const before = Y.encodeStateVector(doc);
      addNote(doc, text);
      return appendUpdate(handle.db, board.id, Y.encodeStateAsUpdate(doc, before));
    };
    const notes = async (prefix: string, n: number) => {
      for (let i = 0; i < n; i++) await note(`${prefix}${i}`);
    };
    /** Deletes the notes whose text starts with `prefix`, one row each; returns their seqs. */
    const remove = async (prefix: string) => {
      const ids = [...getObjectsMap(doc)]
        .filter(([, map]) => String(map.get('text')).startsWith(prefix))
        .map(([id]) => id);
      const seqs: number[] = [];
      for (const id of ids) {
        const before = Y.encodeStateVector(doc);
        deleteObjects(doc, [id]);
        seqs.push(await appendUpdate(handle.db, board.id, Y.encodeStateAsUpdate(doc, before)));
      }
      return seqs;
    };
    return { id: board.id, doc, note, notes, remove };
  }

  async function snapshotOf(boardId: string) {
    const [row] = await handle.db
      .select()
      .from(boardSnapshots)
      .where(eq(boardSnapshots.boardId, boardId));
    return row;
  }

  async function rowsOf(boardId: string) {
    return handle.db
      .select({ seq: boardUpdates.seq, update: boardUpdates.update })
      .from(boardUpdates)
      .where(eq(boardUpdates.boardId, boardId))
      .orderBy(boardUpdates.seq);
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

  async function loadedTexts(boardId: string): Promise<string[]> {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, (await loadBoardState(handle.db, boardId)).update);
    return noteTexts(doc);
  }

  /** Two compactions, then a tail: a snapshot, its previous generation, rows between them. */
  async function twoGenerations() {
    const b = await board();
    await b.notes('first', 3);
    await compact(handle.db, b.id);
    const previous = await snapshotOf(b.id);
    await b.notes('second', 3);
    await compact(handle.db, b.id);
    const snapshot = await snapshotOf(b.id);
    await b.notes('tail', 2);
    return { ...b, previous, snapshot };
  }

  it('AC1: keeps the previous generation and the rows after it; deletes the rows before it', async () => {
    const b = await board();
    await b.notes('first', 3);
    const firstSeqs = await storedSeqs(b.id);
    await compact(handle.db, b.id);
    const gen1 = await snapshotOf(b.id);
    expect(gen1).toMatchObject({ previousUptoSeq: 0, previousForSeq: gen1?.uptoSeq });
    expect(Array.from(gen1?.previousState ?? [])).toEqual(Array.from(Y.mergeUpdates([])));
    expect(await storedSeqs(b.id)).toEqual(firstSeqs);

    await b.notes('second', 2);
    const secondSeqs = (await storedSeqs(b.id)).slice(3);
    await compact(handle.db, b.id);
    const gen2 = await snapshotOf(b.id);
    expect(Array.from(gen2?.previousState ?? [])).toEqual(Array.from(gen1?.state ?? []));
    expect(gen2).toMatchObject({ previousUptoSeq: gen1?.uptoSeq, previousForSeq: gen2?.uptoSeq });
    // The first generation's rows are gone; the second's stay behind its previous generation.
    expect(await storedSeqs(b.id)).toEqual(secondSeqs);
    expect(await loadedTexts(b.id)).toEqual(noteTexts(b.doc));
  });

  for (const [shape, bytes] of CORRUPT_SNAPSHOTS) {
    for (const tail of TAILS) {
      it(`AC2: a ${shape} snapshot with ${tail} loads in full from the previous generation`, async () => {
        const b = await twoGenerations();
        let corruptRow: number | undefined;
        if (tail === 'no tail') {
          await compact(handle.db, b.id);
        } else if (tail === 'a tail with a corrupt row') {
          corruptRow = await appendUpdate(handle.db, b.id, new Uint8Array([0xff, 0xfe]));
          await b.note('after the corrupt row');
        }
        const snapshot = await snapshotOf(b.id);
        await setSnapshot(b.id, { state: bytes });

        const state = await loadBoardState(handle.db, b.id);

        expect(state.corruptSnapshot).toBe(snapshot?.uptoSeq);
        expect(state.corrupt).toEqual(corruptRow === undefined ? [] : [corruptRow]);
        const last = (await storedSeqs(b.id)).at(-1);
        expect(state.seq).toBe(last);
        const doc = new Y.Doc();
        Y.applyUpdate(doc, state.update);
        expect(noteTexts(doc)).toEqual(noteTexts(b.doc));
        expect(Y.encodeStateVector(doc)).toEqual(Y.encodeStateVector(b.doc));
      });
    }
  }

  it('AC3: a compaction rebuilds a corrupt snapshot, keeps the previous generation and deletes nothing', async () => {
    const b = await twoGenerations();
    const rowsBefore = await storedSeqs(b.id);
    await setSnapshot(b.id, { state: new Uint8Array([1, 2, 3]) });

    const result = await compact(handle.db, b.id);

    expect(result).toEqual({ rows: 2, corrupt: [], corruptSnapshot: b.snapshot?.uptoSeq });
    const healed = await snapshotOf(b.id);
    expect(healed?.uptoSeq).toBe(rowsBefore.at(-1));
    expect(healed?.previousForSeq).toBe(healed?.uptoSeq);
    expect(healed?.previousUptoSeq).toBe(b.previous?.uptoSeq);
    expect(Array.from(healed?.previousState ?? [])).toEqual(Array.from(b.previous?.state ?? []));
    expect(await storedSeqs(b.id)).toEqual(rowsBefore);
    expect((await loadBoardState(handle.db, b.id)).corruptSnapshot).toBeNull();
    expect(await loadedTexts(b.id)).toEqual(noteTexts(b.doc));

    // The next compaction is a normal one again: the healed snapshot becomes the previous
    // generation, and the rows the old one needed go.
    const next = await b.note('next');
    expect(await compact(handle.db, b.id)).toEqual({ rows: 1, corrupt: [], corruptSnapshot: null });
    expect(await storedSeqs(b.id)).toEqual([next]);
    expect(await loadedTexts(b.id)).toEqual(noteTexts(b.doc));
  });

  it('AC3: a compaction rebuilds a corrupt snapshot even with no tail', async () => {
    const b = await twoGenerations();
    await compact(handle.db, b.id);
    const snapshot = await snapshotOf(b.id);
    await setSnapshot(b.id, { state: new Uint8Array(0) });

    expect(await compact(handle.db, b.id)).toEqual({
      rows: 0,
      corrupt: [],
      corruptSnapshot: snapshot?.uptoSeq,
    });
    const healed = await snapshotOf(b.id);
    expect(() => Y.decodeUpdate(healed?.state as Uint8Array)).not.toThrow();
    expect((await loadBoardState(handle.db, b.id)).corruptSnapshot).toBeNull();
    expect(await loadedTexts(b.id)).toEqual(noteTexts(b.doc));
  });

  /** Snapshots that parse but lost content their previous generation has. */
  const LOSSY: [string, (b: Awaited<ReturnType<typeof twoGenerations>>) => Uint8Array][] = [
    ['the empty update', () => Y.mergeUpdates([])],
    ['an older generation', (b) => b.previous?.state as Uint8Array],
    ['another board', () => realSnapshot()],
  ];

  for (const [shape, lossy] of LOSSY) {
    it(`AC3: a compaction treats a snapshot that parses but is ${shape} as corrupt`, async () => {
      const b = await twoGenerations();
      expect(b.snapshot?.previousUptoSeq).toBeGreaterThan(0);
      await setSnapshot(b.id, { state: lossy(b) });

      const result = await compact(handle.db, b.id);

      expect(result.corruptSnapshot).toBe(b.snapshot?.uptoSeq);
      expect(await loadedTexts(b.id)).toEqual(noteTexts(b.doc));
    });
  }

  it('a stale snapshot whose missing rows hold deletions only is rebuilt, and the deletions survive (#211)', async () => {
    const b = await board();
    await b.notes('keep', 2);
    await b.notes('gone', 2);
    await compact(handle.db, b.id);
    const gen1 = (await snapshotOf(b.id)) as typeof boardSnapshots.$inferSelect;
    const deletions = await b.remove('gone');
    expect(deletions).toHaveLength(2);
    for (const { seq, update } of await rowsOf(b.id)) {
      if (deletions.includes(seq)) expect(Y.decodeUpdate(update).structs).toHaveLength(0);
    }
    await compact(handle.db, b.id);
    const gen2 = (await snapshotOf(b.id)) as typeof boardSnapshots.$inferSelect;
    expect(gen2.previousUptoSeq).toBe(gen1.uptoSeq);
    // Back to the older generation: what the snapshot lacks is the delete-only rows.
    await setSnapshot(b.id, { state: gen1.state });
    await b.note('tail');

    expect((await compact(handle.db, b.id)).corruptSnapshot).toBe(gen2.uptoSeq);
    expect(await loadedTexts(b.id)).toEqual(['keep0', 'keep1', 'tail']);

    // Two more compactions: the second deletes the delete-only rows, now that a snapshot
    // checked to cover them holds their deletions.
    for (const text of ['more0', 'more1']) {
      await b.note(text);
      expect((await compact(handle.db, b.id)).corruptSnapshot).toBeNull();
      expect(await loadedTexts(b.id)).toEqual(noteTexts(b.doc));
    }
    for (const seq of deletions) expect(await storedSeqs(b.id)).not.toContain(seq);
    expect(await loadedTexts(b.id)).toEqual(['keep0', 'keep1', 'more0', 'more1', 'tail']);
  });

  it('AC4: a fallback skips corrupt rows the previous range holds, and no compaction deletes them', async () => {
    const b = await board();
    await b.notes('first', 2);
    await compact(handle.db, b.id);
    await b.note('before');
    const corrupt = await appendUpdate(handle.db, b.id, new Uint8Array(16).fill(0xff));
    await b.note('after');
    await compact(handle.db, b.id);
    await setSnapshot(b.id, { state: new Uint8Array([9]) });

    expect(await loadBoardState(handle.db, b.id)).toMatchObject({ corrupt: [corrupt] });
    expect(await loadedTexts(b.id)).toEqual(noteTexts(b.doc));
    expect((await compact(handle.db, b.id)).corrupt).toEqual([corrupt]);
    for (let i = 0; i < 3; i++) {
      await b.note(`later ${i}`);
      await compact(handle.db, b.id);
    }
    expect(await storedSeqs(b.id)).toContain(corrupt);
    expect(await loadedTexts(b.id)).toEqual(noteTexts(b.doc));
  });

  /** The board's rows and snapshot, to show a failed load or compaction changed nothing. */
  async function stored(boardId: string) {
    const snapshot = await snapshotOf(boardId);
    return { rows: await storedSeqs(boardId), snapshot: { ...snapshot, updatedAt: undefined } };
  }

  const NO_FALLBACK: [string, (b: Awaited<ReturnType<typeof twoGenerations>>) => Promise<void>][] =
    [
      [
        'a snapshot from before #143 (no previous generation)',
        (b) =>
          setSnapshot(b.id, { previousState: null, previousUptoSeq: null, previousForSeq: null }),
      ],
      [
        'a corrupt previous generation',
        (b) => setSnapshot(b.id, { previousState: new Uint8Array([0xde, 0xad]) }),
      ],
      [
        'a zero-length previous generation',
        (b) => setSnapshot(b.id, { previousState: new Uint8Array(0) }),
      ],
      [
        'a compaction by code from before #143 (previous_for_seq behind upto_seq)',
        async (b) => {
          // What the old code does: merge the tail into the snapshot, delete those rows,
          // and leave the previous_* columns alone.
          const state = (await loadBoardState(handle.db, b.id)).update;
          const upto = (await storedSeqs(b.id)).at(-1) as number;
          await setSnapshot(b.id, { state, uptoSeq: upto });
          await handle.db
            .delete(boardUpdates)
            .where(
              and(
                eq(boardUpdates.boardId, b.id),
                gt(boardUpdates.seq, b.snapshot?.uptoSeq ?? 0),
                lte(boardUpdates.seq, upto),
              ),
            );
        },
      ],
    ];

  for (const [shape, arrange] of NO_FALLBACK) {
    it(`AC5: ${shape} with a corrupt snapshot fails closed and changes nothing`, async () => {
      const b = await twoGenerations();
      await arrange(b);
      const upto = (await snapshotOf(b.id))?.uptoSeq;
      await setSnapshot(b.id, { state: new Uint8Array(8).fill(0xff) });
      const before = await stored(b.id);

      const load = loadBoardState(handle.db, b.id);
      await expect(load).rejects.toBeInstanceOf(CorruptSnapshotError);
      await expect(load).rejects.toMatchObject({ uptoSeq: upto });
      await expect(compact(handle.db, b.id)).rejects.toBeInstanceOf(CorruptSnapshotError);
      expect(await stored(b.id)).toEqual(before);
    });

    it(`AC5/AC7: ${shape} with a valid snapshot loads and compacts as before`, async () => {
      const b = await twoGenerations();
      await arrange(b);

      expect(await loadedTexts(b.id)).toEqual(noteTexts(b.doc));
      await b.note('more');
      await expect(compact(handle.db, b.id)).resolves.toMatchObject({ corruptSnapshot: null });
      expect(await loadedTexts(b.id)).toEqual(noteTexts(b.doc));
      // From here on the board has a usable previous generation again.
      const snapshot = await snapshotOf(b.id);
      expect(snapshot?.previousForSeq).toBe(snapshot?.uptoSeq);
      await setSnapshot(b.id, { state: new Uint8Array([7]) });
      expect(await loadedTexts(b.id)).toEqual(noteTexts(b.doc));
    });
  }

  /**
   * The reviewer's probe: two compactions, then one by code from before #143 (it folds the
   * tail into the snapshot, deletes those rows and leaves the previous_* columns alone).
   * `stale` are the rows between the previous generation and `previous_for_seq`.
   */
  async function afterOldCodeCompaction(options: { corruptInStale?: boolean } = {}) {
    const b = await board();
    await b.notes('a', 3);
    await compact(handle.db, b.id);
    await b.notes('b', 2);
    const corrupt = options.corruptInStale
      ? await appendUpdate(handle.db, b.id, new Uint8Array([0xff, 0xff, 0xff]))
      : undefined;
    await b.note('b2');
    await compact(handle.db, b.id);
    const gen2 = (await snapshotOf(b.id)) as typeof boardSnapshots.$inferSelect;
    await b.notes('c', 2);
    const state = (await loadBoardState(handle.db, b.id)).update;
    const upto = (await storedSeqs(b.id)).at(-1) as number;
    await setSnapshot(b.id, { state, uptoSeq: upto });
    const folded = (await rowsOf(b.id)).filter((r) => r.seq > gen2.uptoSeq).map((r) => r.update);
    await handle.db
      .delete(boardUpdates)
      .where(
        and(
          eq(boardUpdates.boardId, b.id),
          gt(boardUpdates.seq, gen2.uptoSeq),
          lte(boardUpdates.seq, upto),
        ),
      );
    const stale = (await storedSeqs(b.id)).filter((seq) => seq <= gen2.uptoSeq);
    expect(stale.length).toBeGreaterThan(0);
    return { ...b, gen2, stale, corrupt, folded };
  }

  it('deletes the rows an old-code compaction left behind, once the snapshot covers them', async () => {
    const b = await afterOldCodeCompaction();

    for (let i = 0; i < 4; i++) {
      await b.note(`new ${i}`);
      await compact(handle.db, b.id);
      for (const seq of b.stale) expect(await storedSeqs(b.id)).not.toContain(seq);
    }
    expect(await storedSeqs(b.id)).toHaveLength(1);
    expect(await loadedTexts(b.id)).toEqual(noteTexts(b.doc));
  });

  it('keeps a corrupt row among the rows an old-code compaction left behind', async () => {
    const b = await afterOldCodeCompaction({ corruptInStale: true });

    await b.note('new');
    await compact(handle.db, b.id);

    expect((await storedSeqs(b.id)).filter((seq) => b.stale.includes(seq))).toEqual([b.corrupt]);
    expect(await loadedTexts(b.id)).toEqual(noteTexts(b.doc));
  });

  it('keeps the rows an old-code compaction left behind when the snapshot lacks their content', async () => {
    const b = await afterOldCodeCompaction();
    // Parses, but holds only the first generation: the rows' notes are missing.
    const [gen1] = await handle.db
      .select({ state: boardSnapshots.previousState })
      .from(boardSnapshots)
      .where(eq(boardSnapshots.boardId, b.id));
    await setSnapshot(b.id, { state: gen1?.state as Uint8Array });

    await b.note('new');
    await expect(compact(handle.db, b.id)).resolves.toMatchObject({ corruptSnapshot: null });

    for (const seq of b.stale) expect(await storedSeqs(b.id)).toContain(seq);
  });

  /** Compacts after one more note each time, `times` times. */
  async function compactions(b: Awaited<ReturnType<typeof board>>, times: number) {
    for (let i = 0; i < times; i++) {
      await b.note(`later ${i}`);
      await expect(compact(handle.db, b.id)).resolves.toBeDefined();
    }
  }

  it('heals a snapshot that lacks the rows an old-code compaction left behind, then deletes them', async () => {
    const b = await afterOldCodeCompaction();
    const [gen1] = await handle.db
      .select({ state: boardSnapshots.previousState })
      .from(boardSnapshots)
      .where(eq(boardSnapshots.boardId, b.id));
    // Holds what the old code folded, but not the rows it left behind.
    await setSnapshot(b.id, { state: Y.mergeUpdates([gen1?.state as Uint8Array, ...b.folded]) });

    await compactions(b, 1);
    for (const seq of b.stale) expect(await storedSeqs(b.id)).toContain(seq);
    // The kept rows are checked against the next previous generation: the snapshot
    // lacks them, so it is rebuilt with them, and the compaction after that deletes them.
    await b.note('heal');
    await expect(compact(handle.db, b.id)).resolves.toMatchObject({
      corruptSnapshot: expect.any(Number),
    });
    expect(await loadedTexts(b.id)).toEqual(noteTexts(b.doc));
    await compactions(b, 2);
    for (const seq of b.stale) expect(await storedSeqs(b.id)).not.toContain(seq);
    expect(await loadedTexts(b.id)).toEqual(noteTexts(b.doc));
  });

  it('keeps the rows when the previous generation is corrupt, and deletes them once a later one covers them', async () => {
    const b = await twoGenerations();
    const between = (await storedSeqs(b.id)).filter(
      (seq) => seq > (b.previous?.uptoSeq ?? 0) && seq <= (b.snapshot?.uptoSeq ?? 0),
    );
    expect(between.length).toBeGreaterThan(0);
    await setSnapshot(b.id, { previousState: new Uint8Array([0xde, 0xad]) });

    await expect(compact(handle.db, b.id)).resolves.toMatchObject({ corruptSnapshot: null });
    for (const seq of between) expect(await storedSeqs(b.id)).toContain(seq);
    expect(await loadedTexts(b.id)).toEqual(noteTexts(b.doc));
    // A fallback from here still has every row it needs.
    await setSnapshot(b.id, { state: new Uint8Array([1]) });
    expect(await loadedTexts(b.id)).toEqual(noteTexts(b.doc));
    await compact(handle.db, b.id);

    await compactions(b, 2);
    for (const seq of between) expect(await storedSeqs(b.id)).not.toContain(seq);
    expect(await loadedTexts(b.id)).toEqual(noteTexts(b.doc));
  });

  it('keeps the rows when the previous generation is corrupt and the snapshot lacks them, then heals', async () => {
    const b = await twoGenerations();
    const between = (await storedSeqs(b.id)).filter(
      (seq) => seq > (b.previous?.uptoSeq ?? 0) && seq <= (b.snapshot?.uptoSeq ?? 0),
    );
    // Parses, but holds only the first generation; the previous generation is corrupt.
    await setSnapshot(b.id, {
      state: b.previous?.state as Uint8Array,
      previousState: new Uint8Array(0),
    });

    await expect(compact(handle.db, b.id)).resolves.toMatchObject({ corruptSnapshot: null });
    for (const seq of between) expect(await storedSeqs(b.id)).toContain(seq);
    // The next compaction checks the kept rows against the lossy snapshot, now the
    // previous generation, and rebuilds the board with them.
    await b.note('heal');
    await expect(compact(handle.db, b.id)).resolves.toMatchObject({
      corruptSnapshot: expect.any(Number),
    });
    expect(await loadedTexts(b.id)).toEqual(noteTexts(b.doc));
    await compactions(b, 2);
    for (const seq of between) expect(await storedSeqs(b.id)).not.toContain(seq);
    expect(await loadedTexts(b.id)).toEqual(noteTexts(b.doc));
  });

  it('a corrupt snapshot after an old-code compaction fails closed and deletes nothing', async () => {
    const b = await afterOldCodeCompaction();
    await b.note('new');
    await setSnapshot(b.id, { state: new Uint8Array([0xde, 0xad]) });
    const before = await storedSeqs(b.id);

    await expect(compact(handle.db, b.id)).rejects.toBeInstanceOf(CorruptSnapshotError);
    expect(await storedSeqs(b.id)).toEqual(before);
  });

  it('copies the replaced snapshot to previous_state in Postgres, not through the client', async () => {
    const b = await board();
    await b.notes('first', 3);
    await compact(handle.db, b.id);
    const replaced = (await snapshotOf(b.id))?.state as Uint8Array;
    await b.note('second');
    const sent: Uint8Array[] = [];
    const spy = vi.spyOn(pg.Client.prototype, 'query');
    spy.mockImplementation(function (this: pg.Client, ...args: unknown[]) {
      const [config, values] = args as [{ values?: unknown[] } | string, unknown[] | undefined];
      const params = values ?? (typeof config === 'object' ? config.values : undefined) ?? [];
      for (const value of params) if (value instanceof Uint8Array) sent.push(value);
      return (pgQuery as (...a: unknown[]) => unknown).apply(this, args);
    });
    try {
      await compact(handle.db, b.id);
    } finally {
      spy.mockRestore();
    }

    expect(sent.length).toBeGreaterThan(0);
    for (const bytes of sent) expect(Buffer.from(bytes).equals(Buffer.from(replaced))).toBe(false);
    expect(Array.from((await snapshotOf(b.id))?.previousState ?? [])).toEqual(Array.from(replaced));
  });

  it('copies the snapshot the compaction read, even when another session changes it meanwhile', async () => {
    const b = await twoGenerations();
    const other = new pg.Client({ connectionString: databaseUrl });
    const observer = new pg.Client({ connectionString: databaseUrl });
    await Promise.all([other.connect(), observer.connect()]);
    try {
      // The other session holds the snapshot row; the compaction must wait for it.
      await other.query('BEGIN');
      const { rows } = await other.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      await other.query('SELECT 1 FROM board_snapshots WHERE board_id = $1 FOR UPDATE', [b.id]);
      const compacting = compact(handle.db, b.id);
      let blocked = false;
      for (let i = 0; i < 500 && !blocked; i++) {
        const waiting = await observer.query(
          'SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))',
          [rows[0]?.pid],
        );
        blocked = waiting.rows.length > 0;
        if (!blocked) await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(blocked).toBe(true);
      await other.query('UPDATE board_snapshots SET state = $2 WHERE board_id = $1', [
        b.id,
        Buffer.from([0xde, 0xad]),
      ]);
      await other.query('COMMIT');
      await compacting;
    } finally {
      await Promise.all([other.end(), observer.end()]);
    }

    const after = await snapshotOf(b.id);
    expect(() => Y.decodeUpdate(after?.previousState as Uint8Array)).not.toThrow();
    expect(await loadedTexts(b.id)).toEqual(noteTexts(b.doc));
    await setSnapshot(b.id, { state: new Uint8Array([1]) });
    expect(await loadedTexts(b.id)).toEqual(noteTexts(b.doc));
  });

  it('AC7: a board with no snapshot row loads as before', async () => {
    const b = await board();
    await b.notes('only', 2);
    expect((await loadBoardState(handle.db, b.id)).corruptSnapshot).toBeNull();
    expect(await snapshotOf(b.id)).toBeUndefined();
    expect(await loadedTexts(b.id)).toEqual(noteTexts(b.doc));
  });

  it('AC8: a load reads a consistent state while a compaction heals the snapshot mid-load', async () => {
    const b = await twoGenerations();
    await setSnapshot(b.id, { state: new Uint8Array([0xff]) });

    // A second connection holds board_updates locked, so the loader reads the corrupt
    // snapshot and blocks on the tail; meanwhile that connection heals the snapshot and
    // deletes every row, then commits. The loader must still rebuild from its own view.
    const other = new pg.Client({ connectionString: databaseUrl });
    await other.connect();
    try {
      await other.query('BEGIN');
      await other.query('LOCK TABLE board_updates IN ACCESS EXCLUSIVE MODE');
      const loading = loadBoardState(handle.db, b.id);
      await waitForLockWaiter();
      await other.query(
        `UPDATE board_snapshots SET state = $2, upto_seq = (SELECT last_seq FROM boards WHERE id = $1),
           previous_state = NULL, previous_upto_seq = NULL, previous_for_seq = NULL
         WHERE board_id = $1`,
        [b.id, Buffer.from(Y.encodeStateAsUpdate(b.doc))],
      );
      await other.query('DELETE FROM board_updates WHERE board_id = $1', [b.id]);
      await other.query('COMMIT');

      await expect(loading).resolves.toMatchObject({ corruptSnapshot: b.snapshot?.uptoSeq });
      const state = await loading;
      const doc = new Y.Doc();
      Y.applyUpdate(doc, state.update);
      expect(noteTexts(doc)).toEqual(noteTexts(b.doc));
    } finally {
      await other.end();
    }
  });

  it('AC8: appends racing two compaction loops lose nothing while the snapshot keeps getting corrupted', async () => {
    const b = await board();
    const writers = [new Y.Doc(), new Y.Doc()];
    const expected = new Y.Doc();
    let writing = true;
    let healed = 0;
    const compacting = Promise.all(
      [0, 1].map(async () => {
        while (writing) {
          if ((await compact(handle.db, b.id)).corruptSnapshot !== null) healed += 1;
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
      }),
    );
    const corrupting = (async () => {
      while (writing) {
        await handle.db
          .update(boardSnapshots)
          .set({ state: sql`'\\xdeadbeef'::bytea` })
          .where(eq(boardSnapshots.boardId, b.id));
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
    })();
    try {
      await Promise.all(
        writers.map(async (doc, w) => {
          for (let i = 0; i < 150; i++) {
            const before = Y.encodeStateVector(doc);
            addNote(doc, `w${w}-${i}`, i);
            const update = Y.encodeStateAsUpdate(doc, before);
            Y.applyUpdate(expected, update);
            await appendUpdate(handle.db, b.id, update);
          }
        }),
      );
    } finally {
      writing = false;
      await Promise.all([compacting, corrupting]);
    }
    await compact(handle.db, b.id);
    await b.note('settle');
    Y.applyUpdate(expected, Y.encodeStateAsUpdate(b.doc));
    await compact(handle.db, b.id);

    expect(healed).toBeGreaterThan(0);
    expect(await loadedTexts(b.id)).toEqual(noteTexts(expected));
    expect(await loadedTexts(b.id)).toHaveLength(301);
  }, 120_000);

  /**
   * Resolves once some session is waiting for a lock on board_updates. Polls from its own
   * autocommit connection, so each poll sees fresh statistics.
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
});
