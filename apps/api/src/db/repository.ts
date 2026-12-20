import { and, asc, eq, gt, lt, lte, notInArray, sql } from 'drizzle-orm';
import * as Y from 'yjs';
import type { Db } from './client';
import { CorruptSnapshotError, covers, mergeSkippingCorrupt, usableSnapshot } from './merge';
import { clientsOf, contentOf, isEmpty, minus, union, type Content } from './ranges';
import { boardSnapshots, boardUpdates, boards, type Board } from './schema';

export type { Board };

export interface BoardState {
  /** Snapshot and tail merged into a single Yjs update. */
  update: Uint8Array;
  /** Highest update seq included in `update` (0 for a fresh board). */
  seq: number;
  /**
   * Updates after the snapshot, i.e. not compacted yet (ADR-004); after its previous
   * generation when `corruptSnapshot` is set.
   */
  tail: number;
  /** Total bytes of those updates. */
  tailBytes: number;
  /**
   * Seqs of tail updates left out of `update` because they don't parse as Yjs updates, or
   * make the merge throw or the merged state fail to apply (#145).
   */
  corrupt: number[];
  /**
   * `upto_seq` of a stored snapshot that was corrupt, so `update` was rebuilt from its
   * previous generation and the rows after that (#143); null when the snapshot was fine.
   */
  corruptSnapshot: number | null;
}

export interface CompactResult {
  /** Tail rows folded into the snapshot (corrupt ones included). */
  rows: number;
  /** Seqs of tail rows skipped as corrupt (see `BoardState.corrupt`); kept in the table. */
  corrupt: number[];
  /** `upto_seq` of a corrupt snapshot this compaction rebuilt (#143), or null. */
  corruptSnapshot: number | null;
}

export async function getBoardBySlug(db: Db, slug: string): Promise<Board | undefined> {
  const [board] = await db.select().from(boards).where(eq(boards.slug, slug));
  return board;
}

/**
 * Race-safe create: concurrent callers with the same slug all get the same row,
 * and the first creator's display name wins (ADR-006).
 */
export async function createBoardIfAbsent(
  db: Db,
  slug: string,
  displayName: string,
): Promise<{ board: Board; created: boolean }> {
  const [inserted] = await db
    .insert(boards)
    .values({ slug, displayName })
    .onConflictDoNothing({ target: boards.slug })
    .returning();
  if (inserted) return { board: inserted, created: true };
  const existing = await getBoardBySlug(db, slug);
  if (!existing) throw new Error('board vanished after insert conflict');
  return { board: existing, created: false };
}

/**
 * Appends one Yjs update and returns its seq.
 *
 * The board row lock is required, not an optimization target (ADR-004): bigserial
 * hands out seqs before commit, so without it an append could take seq N, a
 * compaction could snapshot upto_seq > N, and then N would commit below the
 * snapshot and never be loaded. The cost is that appends to one board are
 * serialized; appends to different boards are not.
 */
export async function appendUpdate(
  db: Db,
  boardId: string,
  update: Uint8Array,
  origin: string | null = null,
): Promise<number> {
  const [seq] = await appendUpdates(db, boardId, [update], origin);
  if (seq === undefined) throw new Error('insert into board_updates returned no row');
  return seq;
}

/**
 * Appends one or more Yjs updates, one row each, and returns their seqs in ascending order,
 * which is the order of `updates`. Under the board row lock, like {@link appendUpdate}. The
 * gateway stores the updates that queued up behind an append this way (#141), so a board's
 * throughput isn't one update per transaction.
 *
 * One statement, so one round trip (#218): append latency bounds realtime latency (ADR-003,
 * stored before relayed), and on Neon each statement of a transaction is a round trip. A
 * statement is atomic on its own. In order:
 * - `locked` takes the board row lock. It's `MATERIALIZED`, and the INSERT reads it only
 *   through an uncorrelated `EXISTS`, which Postgres runs once before the INSERT's first row,
 *   so no seq is taken before the lock is held (ADR-004).
 * - The INSERT takes seqs in the order of `ord`, the index in `updates`. Nothing is inserted
 *   when the board doesn't exist.
 * - The UPDATE moves `last_seq` to the highest seq taken. It finds the row by the lock, and
 *   re-reads its newest version if an appender that held the lock before changed it.
 */
export async function appendUpdates(
  db: Db,
  boardId: string,
  updates: readonly Uint8Array[],
  origin: string | null = null,
): Promise<number[]> {
  if (updates.length === 0) throw new Error('appendUpdates needs at least one update');
  const values = sql.join(
    updates.map(
      (update, ord) =>
        sql`(${sql.param(update, boardUpdates.update)}::bytea, ${sql.raw(`${ord}`)})`,
    ),
    sql`, `,
  );
  const result = (await db.execute(sql`
    WITH locked AS MATERIALIZED (
      SELECT id FROM boards WHERE id = ${boardId}::uuid FOR UPDATE
    ),
    input (update, ord) AS (VALUES ${values}),
    inserted AS (
      INSERT INTO board_updates (board_id, update, origin)
      SELECT ${boardId}::uuid, input.update, ${origin}::text FROM input
      WHERE EXISTS (SELECT 1 FROM locked)
      ORDER BY input.ord
      RETURNING seq
    ),
    moved AS (
      UPDATE boards SET last_seq = (SELECT max(seq) FROM inserted), updated_at = now()
      WHERE id = (SELECT id FROM locked)
    )
    SELECT seq FROM inserted ORDER BY seq
  `)) as unknown as { rows: { seq: string | number }[] };
  if (result.rows.length === 0) throw new Error(`board ${boardId} not found`);
  return result.rows.map((row) => Number(row.seq));
}

/** The empty Yjs update: the previous generation of a board's first snapshot. */
const EMPTY_UPDATE = Y.mergeUpdates([]);

interface SnapshotRow {
  state: Uint8Array;
  uptoSeq: number;
  previousUptoSeq: number | null;
  previousForSeq: number | null;
}

type Row = { seq: number; update: Uint8Array };

/**
 * Rows in (`after`, `upto`] a compaction deletes, except `keep`: corrupt rows, and rows
 * whose content the new snapshot leaves out (#215).
 */
interface DeleteRange {
  after: number;
  upto: number;
  keep: number[];
}

interface ReadResult {
  state: BoardState;
  snapshot: SnapshotRow | undefined;
  /** Rows after the stored snapshot, whichever base `state` was merged from. */
  rowsAfterSnapshot: number;
  /** For a compaction: rows the snapshot was checked to cover, which it may delete. */
  deleteRange: DeleteRange | null;
  /**
   * For a compaction: where the rows it kept because it couldn't prove the snapshot
   * covers them begin. The next previous generation starts there, so a later compaction
   * checks them against it and deletes them.
   */
  keptAfter: number | null;
  /** Whether `state` left out expired pending content of the snapshot (#215). */
  expired: boolean;
  /** The rows after the stored snapshot. */
  tail: Row[];
  /** For a compaction with a `deleteRange`: its rows. */
  between: Row[];
}

/**
 * Where the snapshot's previous generation ends, if it can rebuild the snapshot: only
 * code from #143 on keeps the rows after it, and it marks that with `previous_for_seq`.
 */
function previousUpto(snapshot: SnapshotRow): number | null {
  return snapshot.previousForSeq === snapshot.uptoSeq ? snapshot.previousUptoSeq : null;
}

/**
 * The rows a compaction may delete once it has checked the snapshot covers them: those
 * between the previous generation and the snapshot. After a compaction by code from
 * before #143 (`previous_for_seq` behind `upto_seq`), the rows between the previous
 * generation and `previous_for_seq`: that code built the snapshot from the one at
 * `previous_for_seq`, which covered them, and deleted the rows after it.
 */
function deletable(snapshot: SnapshotRow): { after: number; upto: number } | null {
  const { uptoSeq, previousUptoSeq, previousForSeq } = snapshot;
  if (previousUptoSeq === null || previousForSeq === null || previousForSeq > uptoSeq) {
    return null;
  }
  return { after: previousUptoSeq, upto: previousForSeq };
}

/** The board's rows after `after`, up to `upto` if given, by seq. */
async function rowsAfter(db: Db, boardId: string, after: number, upto?: number) {
  return db
    .select({ seq: boardUpdates.seq, update: boardUpdates.update })
    .from(boardUpdates)
    .where(
      and(
        eq(boardUpdates.boardId, boardId),
        gt(boardUpdates.seq, after),
        ...(upto === undefined ? [] : [lte(boardUpdates.seq, upto)]),
      ),
    )
    .orderBy(asc(boardUpdates.seq));
}

/** The previous generation's state, if there is one and it parses and applies (#145). */
async function usablePreviousState(db: Db, boardId: string): Promise<Uint8Array | null> {
  const [row] = await db
    .select({ state: boardSnapshots.previousState })
    .from(boardSnapshots)
    .where(eq(boardSnapshots.boardId, boardId));
  return row?.state && usableSnapshot(row.state) ? row.state : null;
}

/**
 * `base` (if any) and `tail` merged, or null if `base` doesn't parse or apply. With
 * `expire`, expired pending content of `base` is left out (#215), and `expired` says
 * whether any was.
 */
function merged(
  base: Uint8Array | undefined,
  tail: Row[],
  uptoSeq: number,
  corruptSnapshot: number | null,
  expire = true,
): { state: BoardState; expired: boolean } | null {
  const result = mergeSkippingCorrupt(base ? [base] : [], tail, { expire });
  if (!result) return null;
  const { update, corrupt, expired } = result;
  return {
    state: {
      update,
      corrupt,
      seq: Math.max(uptoSeq, tail.at(-1)?.seq ?? 0),
      tail: tail.length,
      tailBytes: tail.reduce((sum, r) => sum + r.update.byteLength, 0),
      corruptSnapshot,
    },
    expired,
  };
}

/**
 * Snapshot plus tail. A snapshot that doesn't parse or doesn't apply (#145) is replaced
 * by its previous generation plus every row after it, which compaction keeps for one
 * cycle (#143).
 *
 * `compacting`: the snapshot row is locked, and the rows the compaction may delete
 * (`deletable`) are checked first: the snapshot must cover them merged onto the previous
 * generation. A usable snapshot that fails the check is replaced the same way, before
 * the loss could become permanent. When coverage can't be proved (no usable previous
 * generation) or the snapshot can't be rebuilt (after an old-code compaction), the rows
 * stay and the compaction goes ahead (`keptAfter`). Only a snapshot that isn't usable,
 * with no usable previous generation to rebuild it from, throws.
 */
async function readState(db: Db, boardId: string, compacting: boolean): Promise<ReadResult> {
  const query = db
    .select({
      state: boardSnapshots.state,
      uptoSeq: boardSnapshots.uptoSeq,
      previousUptoSeq: boardSnapshots.previousUptoSeq,
      previousForSeq: boardSnapshots.previousForSeq,
    })
    .from(boardSnapshots)
    .where(eq(boardSnapshots.boardId, boardId));
  // Locked, so the compaction's server-side copy of `state` is the state read here.
  const [snapshot] = compacting ? await query.for('update') : await query;
  const since = snapshot?.uptoSeq ?? 0;
  const tail = await rowsAfter(db, boardId, since);
  const read = merged(snapshot?.state, tail, since, null);
  const result = (
    { state, expired }: { state: BoardState; expired: boolean },
    {
      deleteRange = null,
      keptAfter = null,
      between = [],
    }: Pick<Partial<ReadResult>, 'deleteRange' | 'keptAfter' | 'between'> = {},
  ): ReadResult => ({
    state,
    expired,
    snapshot,
    rowsAfterSnapshot: tail.length,
    deleteRange,
    keptAfter,
    tail,
    between,
  });
  // Without a snapshot there is no base input, so the merge can't fail.
  if (!snapshot) return result(read as { state: BoardState; expired: boolean });
  // A compaction with no tail deletes nothing, so it needs no check.
  if (read && (!compacting || tail.length === 0)) return result(read);
  const upto = previousUpto(snapshot);
  const range = read
    ? deletable(snapshot)
    : upto === null
      ? null
      : { after: upto, upto: snapshot.uptoSeq };
  if (range === null) {
    if (read) return result(read);
    throw new CorruptSnapshotError(snapshot.uptoSeq);
  }
  const previous = await usablePreviousState(db, boardId);
  // Coverage can't be proved without a usable previous generation: keep the rows.
  if (read && previous === null) return result(read, { keptAfter: range.after });
  if (previous === null) throw new CorruptSnapshotError(snapshot.uptoSeq);
  const between = await rowsAfter(db, boardId, range.after, range.upto);
  if (read) {
    // `previous` is usable, so these merges can't fail. A snapshot is merged with expiry,
    // or without it where `keepDropped` left nothing out (#215); either one will do. The
    // second merge runs only when the first doesn't match: expiry rebuilds the state from
    // a doc, whose delete set also lists the children of deleted objects.
    const expected = (expire: boolean) =>
      mergeSkippingCorrupt([previous], between, { expire }) as {
        update: Uint8Array;
        corrupt: number[];
      };
    const coveredBy = (merge: { update: Uint8Array; corrupt: number[] }) =>
      covers(snapshot.state, merge.update) ? merge : null;
    const match = coveredBy(expected(true)) ?? coveredBy(expected(false));
    if (match) {
      return result(read, { deleteRange: { ...range, keep: match.corrupt }, between });
    }
    // After an old-code compaction the rows after `previous_for_seq` are gone, so the
    // snapshot can't be rebuilt: keep the rows.
    if (upto === null) return result(read, { keptAfter: range.after });
  }
  // `previous` is usable, so this merge can't fail. Nothing expires here: the rebuilt
  // snapshot holds all its previous generation held, which the rule in `compact` needs.
  const rebuilt = merged(
    previous,
    [...between, ...tail],
    snapshot.uptoSeq,
    snapshot.uptoSeq,
    false,
  );
  return result(rebuilt as { state: BoardState; expired: boolean });
}

/**
 * Latest snapshot plus every update after it, merged into one Yjs update. All reads
 * share one REPEATABLE READ snapshot: otherwise a compaction committing between them
 * could pair an old snapshot with a tail whose rows were already deleted.
 */
export async function loadBoardState(db: Db, boardId: string): Promise<BoardState> {
  const { state } = await db.transaction((tx) => readState(tx, boardId, false), {
    isolationLevel: 'repeatable read',
    accessMode: 'read only',
  });
  return state;
}

async function deleteRows(db: Db, boardId: string, { after, upto, keep }: DeleteRange) {
  if (after >= upto) return;
  await db
    .delete(boardUpdates)
    .where(
      and(
        eq(boardUpdates.boardId, boardId),
        gt(boardUpdates.seq, after),
        lte(boardUpdates.seq, upto),
        ...(keep.length > 0 ? [notInArray(boardUpdates.seq, keep)] : []),
      ),
    );
}

/**
 * What a compaction writes and deletes when its snapshot left out expired pending
 * content of the one it replaces (#215). No compaction may remove the last server copy of
 * content a client sent, and the next compaction overwrites the replaced snapshot. So:
 * - Content is left out only when this compaction read its delete range.
 * - Every row in the delete range with a struct or deletion of a client whose content
 *   was left out stays, as corrupt rows do, with no judgement of what it covers.
 * - The content left out (what the replaced snapshot holds that the new one doesn't) and
 *   every row deleted must lie inside the new snapshot and those rows, by exact struct
 *   ids and deletions (`contentOf`).
 * Otherwise nothing is left out: the snapshot is merged again with `expire` off, and the
 * delete range is the one `readState` checked. That's the case when the content came
 * from rows that are gone or that no delete range reads (a snapshot from before #215,
 * one rebuilt by healing, no usable previous generation).
 */
function keepDropped(
  replaced: Uint8Array,
  { state, tail, deleteRange, between }: ReadResult,
): { update: Uint8Array; deleteRange: DeleteRange | null } {
  const whole = () => {
    // The replaced snapshot is usable (it was merged), so this merge can't fail.
    const merged = mergeSkippingCorrupt([replaced], tail, { expire: false }) as {
      update: Uint8Array;
    };
    return { update: merged.update, deleteRange };
  };
  if (!deleteRange) return whole();
  const next = contentOf(state.update);
  const dropped = minus(contentOf(replaced), next);
  const clients = clientsOf(dropped);
  const rows = between
    .filter((r) => !deleteRange.keep.includes(r.seq))
    .map((r) => ({ seq: r.seq, content: contentOf(r.update) }));
  const keeps = (r: { content: Content }) =>
    [...clientsOf(r.content)].some((client) => clients.has(client));
  const kept = rows.filter(keeps);
  // Exactly: what leaves the snapshots or is deleted is in the new snapshot or a kept row.
  const removed = union([dropped, ...rows.filter((r) => !keeps(r)).map((r) => r.content)]);
  const held = union([next, ...kept.map((r) => r.content)]);
  if (!isEmpty(minus(removed, held))) return whole();
  const keep = [...deleteRange.keep, ...kept.map((r) => r.seq)];
  return { update: state.update, deleteRange: { ...deleteRange, keep } };
}

/**
 * Folds all updates since the last snapshot into a new snapshot, in one transaction
 * (ADR-004). The replaced snapshot becomes the previous generation, and the rows after
 * it stay until the next compaction, so a corrupt snapshot can be rebuilt (#143); the
 * rows the old previous generation needed are deleted, once the snapshot is checked to
 * cover them. A corrupt snapshot is rebuilt from its previous generation, which stays,
 * and nothing is deleted. Rows whose content the new snapshot leaves out as expired
 * pending content stay (`keepDropped`, #215).
 *
 * The replaced snapshot is copied to `previous_state` by Postgres, not sent back, so no
 * statement carries more than one snapshot (`MAX_SNAPSHOT_BYTES`).
 *
 * The board row lock is the per-board lock that makes this safe alongside appends: it's
 * transaction-scoped, so it holds on any driver that runs the transaction on one session
 * (node-postgres, Neon's WebSocket Pool). Corrupt tail rows are left out of the snapshot
 * and never deleted, by this run or later ones, so they stay available for inspection;
 * the snapshots' `upto_seq` comes to cover them, so loads stop reading them.
 */
export async function compact(db: Db, boardId: string): Promise<CompactResult> {
  return db.transaction(async (tx) => {
    await tx.select({ id: boards.id }).from(boards).where(eq(boards.id, boardId)).for('update');
    const read = await readState(tx, boardId, true);
    const { state, snapshot, rowsAfterSnapshot, keptAfter } = read;
    const { seq, corrupt, corruptSnapshot } = state;
    if (snapshot && corruptSnapshot !== null) {
      await tx
        .update(boardSnapshots)
        .set({ state: state.update, uptoSeq: seq, previousForSeq: seq, updatedAt: sql`now()` })
        .where(eq(boardSnapshots.boardId, boardId));
      return { rows: rowsAfterSnapshot, corrupt, corruptSnapshot };
    }
    if (state.tail === 0) return { rows: 0, corrupt, corruptSnapshot };
    const { update, deleteRange } =
      snapshot && read.expired
        ? keepDropped(snapshot.state, read)
        : { update: state.update, deleteRange: read.deleteRange };
    if (deleteRange) await deleteRows(tx, boardId, deleteRange);
    await tx
      .insert(boardSnapshots)
      .values({
        boardId,
        state: update,
        uptoSeq: seq,
        previousState: EMPTY_UPDATE,
        previousUptoSeq: 0,
        previousForSeq: seq,
      })
      .onConflictDoUpdate({
        target: boardSnapshots.boardId,
        set: {
          state: update,
          uptoSeq: seq,
          // The stored row's values, before this update: the snapshot `readState` locked.
          previousState: sql`${boardSnapshots.state}`,
          previousUptoSeq: keptAfter ?? sql`${boardSnapshots.uptoSeq}`,
          previousForSeq: seq,
          updatedAt: sql`now()`,
        },
      });
    return { rows: state.tail, corrupt, corruptSnapshot };
  });
}

/**
 * Boards with updates since their last snapshot and no append for `idleForMs`, least
 * recently updated first. Live boards are compacted by the gateway as they grow; these
 * are the ones whose small tails would otherwise be replayed on every load (ADR-004).
 */
export async function idleBoardsWithTail(
  db: Db,
  idleForMs: number,
  limit: number,
): Promise<string[]> {
  const rows = await db
    .select({ id: boards.id })
    .from(boards)
    .leftJoin(boardSnapshots, eq(boardSnapshots.boardId, boards.id))
    .where(
      and(
        gt(boards.lastSeq, sql`coalesce(${boardSnapshots.uptoSeq}, 0)`),
        lt(boards.updatedAt, sql`now() - make_interval(secs => ${idleForMs / 1000})`),
      ),
    )
    .orderBy(asc(boards.updatedAt))
    .limit(limit);
  return rows.map((r) => r.id);
}
