import type { Db } from '../db/client';
import {
  appendUpdate,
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
  append(boardId: string, update: Uint8Array, origin: string): Promise<number>;
  compact(boardId: string): Promise<CompactResult>;
}

export function createDbStore(db: Db): BoardStore {
  return {
    async findBoard(slug) {
      const board = await getBoardBySlug(db, slug);
      return board && { id: board.id, slug: board.slug };
    },
    load: (boardId) => loadBoardState(db, boardId),
    append: (boardId, update, origin) => appendUpdate(db, boardId, update, origin),
    compact: (boardId) => compact(db, boardId),
  };
}
