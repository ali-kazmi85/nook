import type { Db } from '../db/client';
import { createBoardIfAbsent, getBoardBySlug } from '../db/repository';

/** What the boards API reads from a board row. `id` is for logs only, never responses. */
export interface BoardRecord {
  id: string;
  slug: string;
  displayName: string;
}

/** Board lookup and race-safe creation, keyed by slug (ADR-006). */
export interface BoardDirectory {
  find(slug: string): Promise<BoardRecord | undefined>;
  createIfAbsent(
    slug: string,
    displayName: string,
  ): Promise<{ board: BoardRecord; created: boolean }>;
}

export function createDbDirectory(db: Db): BoardDirectory {
  return {
    find: (slug) => getBoardBySlug(db, slug),
    createIfAbsent: (slug, displayName) => createBoardIfAbsent(db, slug, displayName),
  };
}
