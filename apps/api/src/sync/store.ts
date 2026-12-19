import type { Db } from '../db/client';
import {
  appendUpdates,
  compact,
  getBoardBySlug,
  loadBoardState,
  type BoardState,
  type CompactResult,
} from '../db/repository';

export interface BoardRef {
  id: string;
  slug: string;
}

/** What the gateway needs from persistence (ADR-004). */
export interface BoardStore {
  findBoard(slug: string): Promise<BoardRef | undefined>;
  load(boardId: string): Promise<BoardState>;
  /** Stores the updates in one transaction, one row each (#141). */
  append(boardId: string, updates: readonly Uint8Array[], origin: string): Promise<void>;
  compact(boardId: string): Promise<CompactResult>;
}

export function createDbStore(db: Db): BoardStore {
  return {
    async findBoard(slug) {
      const board = await getBoardBySlug(db, slug);
      return board && { id: board.id, slug: board.slug };
    },
    load: (boardId) => loadBoardState(db, boardId),
    async append(boardId, updates, origin) {
      await appendUpdates(db, boardId, updates, origin);
    },
    compact: (boardId) => compact(db, boardId),
  };
}
