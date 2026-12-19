import { randomUUID } from 'node:crypto';
import * as Y from 'yjs';
import type { BoardState, CompactResult } from '../db/repository';
import type { BoardRef, BoardStore } from '../sync/store';

/** In-memory BoardStore for gateway tests that don't need Postgres. */
export class MemoryStore implements BoardStore {
  readonly updates = new Map<string, { seq: number; update: Uint8Array; origin: string }[]>();
  private readonly boards = new Map<string, BoardRef>();
  private seq = 0;
  /** When set, `append` rejects with this error. */
  failAppends: Error | null = null;
  /** How many updates each `append` call stored, in order. */
  readonly appends: number[] = [];
  loads = 0;
  compactions = 0;

  addBoard(slug: string): BoardRef {
    const board = { id: randomUUID(), slug };
    this.boards.set(slug, board);
    this.updates.set(board.id, []);
    return board;
  }

  /** The board's persisted state as a doc. */
  docOf(boardId: string): Y.Doc {
    const doc = new Y.Doc();
    for (const { update } of this.updates.get(boardId) ?? []) Y.applyUpdate(doc, update);
    return doc;
  }

  async findBoard(slug: string) {
    return this.boards.get(slug);
  }

  async load(boardId: string): Promise<BoardState> {
    this.loads += 1;
    const rows = this.updates.get(boardId) ?? [];
    return {
      update: Y.mergeUpdates(rows.map((r) => r.update)),
      seq: rows.at(-1)?.seq ?? 0,
      tail: rows.length,
      tailBytes: rows.reduce((sum, r) => sum + r.update.byteLength, 0),
      corrupt: [],
      corruptSnapshot: null,
    };
  }

  async append(boardId: string, updates: readonly Uint8Array[], origin: string) {
    if (this.failAppends) throw this.failAppends;
    const rows = this.updates.get(boardId);
    if (!rows) throw new Error(`board ${boardId} not found`);
    this.appends.push(updates.length);
    for (const update of updates) {
      this.seq += 1;
      rows.push({ seq: this.seq, update, origin });
    }
  }

  async compact(boardId: string): Promise<CompactResult> {
    this.compactions += 1;
    const rows = this.updates.get(boardId) ?? [];
    const count = rows.length;
    const merged = Y.mergeUpdates(rows.map((r) => r.update));
    this.updates.set(boardId, [{ seq: this.seq, update: merged, origin: 'compact' }]);
    return { rows: count, corrupt: [], corruptSnapshot: null };
  }
}
