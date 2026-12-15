import { and, asc, eq, gt, lte, sql } from 'drizzle-orm';
import * as Y from 'yjs';
import type { Db } from './client';
import { boardSnapshots, boardUpdates, boards, type Board } from './schema';

export type { Board };

export interface BoardState {
  /** Snapshot and tail merged into a single Yjs update. */
  update: Uint8Array;
  /** Highest update seq included in `update` (0 for a fresh board). */
  seq: number;
  /** Updates after the snapshot, i.e. not compacted yet (ADR-004). */
  tail: number;
  /** Total bytes of those updates. */
  tailBytes: number;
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
  if (!existing) throw new Error(`board "${slug}" vanished after insert conflict`);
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
  return db.transaction(async (tx) => {
    const locked = await tx
      .select({ id: boards.id })
      .from(boards)
      .where(eq(boards.id, boardId))
      .for('update');
    if (locked.length === 0) throw new Error(`board ${boardId} not found`);
    const [row] = await tx
      .insert(boardUpdates)
      .values({ boardId, update, origin })
      .returning({ seq: boardUpdates.seq });
    if (!row) throw new Error('insert into board_updates returned no row');
    await tx
      .update(boards)
      .set({ lastSeq: row.seq, updatedAt: sql`now()` })
      .where(eq(boards.id, boardId));
    return row.seq;
  });
}

async function readState(db: Db, boardId: string): Promise<BoardState> {
  const [snapshot] = await db
    .select({ state: boardSnapshots.state, uptoSeq: boardSnapshots.uptoSeq })
    .from(boardSnapshots)
    .where(eq(boardSnapshots.boardId, boardId));
  const since = snapshot?.uptoSeq ?? 0;
  const tail = await db
    .select({ seq: boardUpdates.seq, update: boardUpdates.update })
    .from(boardUpdates)
    .where(and(eq(boardUpdates.boardId, boardId), gt(boardUpdates.seq, since)))
    .orderBy(asc(boardUpdates.seq));
  const parts = [...(snapshot ? [snapshot.state] : []), ...tail.map((r) => r.update)];
  return {
    update: Y.mergeUpdates(parts),
    seq: tail.at(-1)?.seq ?? since,
    tail: tail.length,
    tailBytes: tail.reduce((sum, r) => sum + r.update.byteLength, 0),
  };
}

/**
 * Latest snapshot plus every update after it, merged into one Yjs update. Both reads
 * share one REPEATABLE READ snapshot: otherwise a compaction committing between them
 * could pair an old snapshot with a tail whose rows were already deleted.
 */
export async function loadBoardState(db: Db, boardId: string): Promise<BoardState> {
  return db.transaction((tx) => readState(tx, boardId), {
    isolationLevel: 'repeatable read',
    accessMode: 'read only',
  });
}

/**
 * Folds all updates since the last snapshot into a new snapshot and deletes the
 * compacted rows, in one transaction (ADR-004). Returns how many rows were compacted.
 */
export async function compact(db: Db, boardId: string): Promise<number> {
  return db.transaction(async (tx) => {
    await tx.select({ id: boards.id }).from(boards).where(eq(boards.id, boardId)).for('update');
    const { update, seq, tail } = await readState(tx, boardId);
    if (tail === 0) return 0;
    await tx
      .insert(boardSnapshots)
      .values({ boardId, state: update, uptoSeq: seq })
      .onConflictDoUpdate({
        target: boardSnapshots.boardId,
        set: { state: update, uptoSeq: seq, updatedAt: sql`now()` },
      });
    await tx
      .delete(boardUpdates)
      .where(and(eq(boardUpdates.boardId, boardId), lte(boardUpdates.seq, seq)));
    return tail;
  });
}
