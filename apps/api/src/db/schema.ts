import { sql } from 'drizzle-orm';
import {
  bigint,
  bigserial,
  customType,
  index,
  pgTable,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';

const bytea = customType<{ data: Uint8Array; driverData: Uint8Array }>({
  dataType: () => 'bytea',
  toDriver: (value) => Buffer.from(value.buffer, value.byteOffset, value.byteLength),
  fromDriver: (value) => new Uint8Array(value.buffer, value.byteOffset, value.byteLength),
});

const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();
const updatedAt = () => timestamp('updated_at', { withTimezone: true }).notNull().defaultNow();

/** One row per board. `slug` is the normalized board name (ADR-006). */
export const boards = pgTable('boards', {
  id: uuid('id')
    .primaryKey()
    .default(sql`gen_random_uuid()`),
  slug: text('slug').notNull().unique(),
  displayName: text('display_name').notNull(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
  lastSeq: bigint('last_seq', { mode: 'number' }).notNull().default(0),
});

/** Append-only Yjs update log (ADR-004). */
export const boardUpdates = pgTable(
  'board_updates',
  {
    seq: bigserial('seq', { mode: 'number' }).primaryKey(),
    boardId: uuid('board_id')
      .notNull()
      .references(() => boards.id, { onDelete: 'cascade' }),
    update: bytea('update').notNull(),
    origin: text('origin'),
    createdAt: createdAt(),
  },
  (t) => [index('board_updates_board_id_seq_idx').on(t.boardId, t.seq)],
);

/**
 * Latest compacted state per board; covers every update with seq <= upto_seq. The
 * previous generation (#143) is the snapshot this one replaced: with the rows after
 * `previous_upto_seq`, which compaction keeps for one more cycle, it rebuilds the board
 * when `state` is corrupt. It backs `state` only while `previous_for_seq = upto_seq`;
 * code from before #143 compacts without setting it, and deletes those rows.
 */
export const boardSnapshots = pgTable('board_snapshots', {
  boardId: uuid('board_id')
    .primaryKey()
    .references(() => boards.id, { onDelete: 'cascade' }),
  state: bytea('state').notNull(),
  uptoSeq: bigint('upto_seq', { mode: 'number' }).notNull(),
  updatedAt: updatedAt(),
  previousState: bytea('previous_state'),
  previousUptoSeq: bigint('previous_upto_seq', { mode: 'number' }),
  previousForSeq: bigint('previous_for_seq', { mode: 'number' }),
});

export type Board = typeof boards.$inferSelect;
