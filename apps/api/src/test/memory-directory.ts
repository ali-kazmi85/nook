import { randomUUID } from 'node:crypto';
import type { BoardDirectory, BoardRecord } from '../boards/directory';

/** In-memory BoardDirectory for API tests that don't need Postgres. */
export class MemoryDirectory implements BoardDirectory {
  readonly boards = new Map<string, BoardRecord>();

  async find(slug: string) {
    return this.boards.get(slug);
  }

  async createIfAbsent(slug: string, displayName: string) {
    const existing = this.boards.get(slug);
    if (existing) return { board: existing, created: false };
    const board = { id: randomUUID(), slug, displayName };
    this.boards.set(slug, board);
    return { board, created: true };
  }
}
