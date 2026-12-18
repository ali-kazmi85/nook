import type { Db } from '../db/client';
import { compact, idleBoardsWithTail, type CompactResult } from '../db/repository';
import { CorruptSnapshotError } from '../db/merge';
import { errorSummary } from '../log';

/** A board counts as idle once nothing was appended to it for this long. */
export const IDLE_FOR_MS = 60 * 60 * 1000;
/** Most boards one run looks at; the rest wait for the next day. */
export const MAX_BOARDS_PER_RUN = 200;
/** One run stops starting compactions after this long, well inside the function's limit. */
export const RUN_BUDGET_MS = 60 * 1000;

export interface IdleCompactor {
  idleBoards(idleForMs: number, limit: number): Promise<string[]>;
  compact(boardId: string): Promise<CompactResult>;
}

export interface CompactIdleResult {
  /** Boards compacted. */
  boards: number;
  /** Tail rows folded into snapshots. */
  rows: number;
  /** Boards whose compaction threw. */
  failed: number;
  /** Idle boards this run didn't get to (budget spent, or more than one run's worth). */
  more: boolean;
}

export interface CompactIdleOptions {
  idleForMs?: number;
  maxBoards?: number;
  budgetMs?: number;
  now?: () => number;
}

export function createDbIdleCompactor(db: Db): IdleCompactor {
  return {
    idleBoards: (idleForMs, limit) => idleBoardsWithTail(db, idleForMs, limit),
    compact: (boardId) => compact(db, boardId),
  };
}

/**
 * The daily Vercel Schedule's work (ADR-004): compacts idle boards one at a time,
 * oldest first. A board that fails is logged and skipped, so it can't stop the rest.
 */
export async function compactIdleBoards(
  compactor: IdleCompactor,
  log: (event: Record<string, unknown>) => void,
  {
    idleForMs = IDLE_FOR_MS,
    maxBoards = MAX_BOARDS_PER_RUN,
    budgetMs = RUN_BUDGET_MS,
    now = () => performance.now(),
  }: CompactIdleOptions = {},
): Promise<CompactIdleResult> {
  const started = now();
  const ids = await compactor.idleBoards(idleForMs, maxBoards);
  // A full batch may have left idle boards behind it.
  const result: CompactIdleResult = {
    boards: 0,
    rows: 0,
    failed: 0,
    more: ids.length >= maxBoards,
  };
  for (const board of ids) {
    if (now() - started >= budgetMs) {
      result.more = true;
      break;
    }
    try {
      const { rows, corrupt, corruptSnapshot } = await compactor.compact(board);
      for (const seq of corrupt) log({ event: 'persist_corrupt', board, seq });
      if (corruptSnapshot !== null) {
        log({ event: 'snapshot_corrupt', board, upto_seq: corruptSnapshot, recovered: true });
      }
      result.boards += 1;
      result.rows += rows;
    } catch (error) {
      result.failed += 1;
      if (error instanceof CorruptSnapshotError) {
        log({ event: 'snapshot_corrupt', board, upto_seq: error.uptoSeq, recovered: false });
      }
      log({ event: 'compact_fail', board, ...errorSummary(error) });
    }
  }
  log({ event: 'cron_compact', ...result, cron_ms: Math.round(now() - started) });
  return result;
}
