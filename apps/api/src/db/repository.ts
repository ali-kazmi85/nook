import { and, asc, eq, gt, lt, lte, notInArray, sql } from 'drizzle-orm';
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
  /** Seqs of tail updates left out of `update` because they don't parse as Yjs updates. */
  corrupt: number[];
}

export interface CompactResult {
  /** Tail rows folded into the snapshot (corrupt ones included). */
  rows: number;
  /** Seqs of tail rows skipped because they don't parse; kept in the table, below the snapshot. */
  corrupt: number[];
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

function parses(update: Uint8Array): boolean {
  try {
    Y.decodeUpdate(update);
    return true;
  } catch {
    return false;
  }
}

async function readState(db: Db, boardId: string): Promise<BoardState & { since: number }> {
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
  const base = snapshot ? [snapshot.state] : [];
  const { update, corrupt } = mergeSkippingCorrupt(base, tail);
  return {
    update,
    since,
    seq: tail.at(-1)?.seq ?? since,
    tail: tail.length,
    tailBytes: tail.reduce((sum, r) => sum + r.update.byteLength, 0),
    corrupt,
  };
}

/**
 * Merges the snapshot and the tail, leaving out tail rows that don't parse: one would
 * make the merge throw (or, alone, become the board's state) and the board unloadable.
 *
 * The fast path relies on how yjs (13.6) merges: with two or more inputs, `mergeUpdates`
 * reads every input to its end with the same struct reader and delete-set reader that
 * `decodeUpdate` uses, so it throws exactly when some input doesn't parse. With one
 * input it returns it unread, so a lone tail row is always checked with `parses`.
 * `repository.merge.test.ts` pins both behaviours. Clean loads parse each row once.
 */
export function mergeSkippingCorrupt(
  base: Uint8Array[],
  tail: { seq: number; update: Uint8Array }[],
): { update: Uint8Array; corrupt: number[] } {
  const inputs = [...base, ...tail.map((r) => r.update)];
  if (inputs.length >= 2) {
    try {
      return { update: Y.mergeUpdates(inputs), corrupt: [] };
    } catch {
      // Some row doesn't parse: find it below.
    }
  }
  const parts = [...base];
  const corrupt: number[] = [];
  for (const row of tail) {
    if (parses(row.update)) parts.push(row.update);
    else corrupt.push(row.seq);
  }
  return { update: Y.mergeUpdates(parts), corrupt };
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
 * compacted rows, in one transaction (ADR-004). The board row lock is the per-board
 * lock that makes this safe alongside appends: it's transaction-scoped, so it holds on
 * any driver that runs the transaction on one session (node-postgres, Neon's
 * WebSocket Pool). Corrupt tail rows are left out of the snapshot and never deleted, by
 * this run or later ones, so they stay available for inspection; the snapshot's
 * `upto_seq` covers them, so loads never read them again.
 */
export async function compact(db: Db, boardId: string): Promise<CompactResult> {
  return db.transaction(async (tx) => {
    await tx.select({ id: boards.id }).from(boards).where(eq(boards.id, boardId)).for('update');
    const { update, since, seq, tail, corrupt } = await readState(tx, boardId);
    if (tail === 0) return { rows: 0, corrupt };
    await tx
      .insert(boardSnapshots)
      .values({ boardId, state: update, uptoSeq: seq })
      .onConflictDoUpdate({
        target: boardSnapshots.boardId,
        set: { state: update, uptoSeq: seq, updatedAt: sql`now()` },
      });
    await tx.delete(boardUpdates).where(
      and(
        eq(boardUpdates.boardId, boardId),
        // Only this run's range: corrupt rows kept by earlier runs sit at or below `since`.
        gt(boardUpdates.seq, since),
        lte(boardUpdates.seq, seq),
        ...(corrupt.length > 0 ? [notInArray(boardUpdates.seq, corrupt)] : []),
      ),
    );
    return { rows: tail, corrupt };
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
