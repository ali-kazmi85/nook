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

/** Latest compacted state per board; covers every update with seq <= upto_seq. */
export const boardSnapshots = pgTable('board_snapshots', {
  boardId: uuid('board_id')
    .primaryKey()
    .references(() => boards.id, { onDelete: 'cascade' }),
  state: bytea('state').notNull(),
  uptoSeq: bigint('upto_seq', { mode: 'number' }).notNull(),
  updatedAt: updatedAt(),
});

export type Board = typeof boards.$inferSelect;
