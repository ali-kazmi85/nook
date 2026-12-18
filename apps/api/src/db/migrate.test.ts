import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import pg from 'pg';
import { createDb, type DbHandle } from './client';
import { MIGRATION_LOCK_KEY, migrateDb, migrationsFolder } from './migrate';
import { compact, loadBoardState } from './repository';
import {
  appliedMigrations,
  journalMigrations,
  testDatabaseUrl,
  withFreshDatabase,
} from './test-database';

const databaseUrl = testDatabaseUrl();

/** Holds the migration lock from another session, like a migrator in another build. */
async function holdMigrationLock(url: string): Promise<pg.Client> {
  const other = new pg.Client({ connectionString: url });
  await other.connect();
  await other.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
  return other;
}

/**
 * Lock tests get their own database: advisory locks are per database, so other
 * test files migrating the shared test database can't contend with them.
 */
async function withIsolatedDb(use: (handle: DbHandle, url: string) => Promise<void>) {
  await withFreshDatabase(databaseUrl as string, async (url) => {
    const handle = createDb(url);
    try {
      await use(handle, url);
    } finally {
      await handle.close();
    }
  });
}

describe.skipIf(!databaseUrl)('migrateDb (Postgres)', () => {
  it('migrates a fresh database once, even when three migrators race', async () => {
    await withIsolatedDb(async (fresh, url) => {
      await Promise.all([migrateDb(fresh), migrateDb(fresh), migrateDb(fresh)]);
      await migrateDb(fresh);
      expect(await appliedMigrations(url)).toBe(journalMigrations());
    });
  });

  it('waits for another migrator holding the lock', async () => {
    await withIsolatedDb(async (handle, url) => {
      const other = await holdMigrationLock(url);
      try {
        let done = false;
        const run = migrateDb(handle).then(() => {
          done = true;
        });
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(done).toBe(false);
        await other.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]);
        await run;
        expect(done).toBe(true);
      } finally {
        await other.end();
      }
    });
  });

  it('fails with a clear error when the lock is held past the timeout', async () => {
    await withIsolatedDb(async (handle, url) => {
      const other = await holdMigrationLock(url);
      try {
        await expect(migrateDb(handle, { lockTimeoutMs: 200 })).rejects.toThrow(
          'another migration has held the migration lock for over 200 ms',
        );
      } finally {
        await other.end();
      }
      await migrateDb(handle, { lockTimeoutMs: 200 });
    });
  });

  it('rethrows other errors while waiting for the lock unchanged', async () => {
    await withIsolatedDb(async (handle, url) => {
      const other = await holdMigrationLock(url);
      try {
        const run = migrateDb(handle, { lockTimeoutMs: 3_000 }).then(
          () => undefined,
          (e: unknown) => e as Error,
        );
        // Cancel the waiting migrator's query: Postgres reports query_canceled (57014).
        for (let i = 0; i < 200; i++) {
          const { rows } = await other.query<{ n: number }>(
            `SELECT count(pg_cancel_backend(l.pid))::int AS n FROM pg_locks l
             JOIN pg_database d ON d.oid = l.database
             WHERE l.locktype = 'advisory' AND NOT l.granted
               AND l.objid = $1 AND d.datname = current_database()`,
            [MIGRATION_LOCK_KEY],
          );
          if ((rows[0]?.n ?? 0) > 0) break;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        const error = await run;
        expect(error).toBeInstanceOf(Error);
        expect(error?.message).not.toContain('another migration has held the migration lock');
        expect((error?.cause as { code?: string } | undefined)?.code).toBe('57014');
      } finally {
        await other.end();
      }
    });
  });

  it('adds the previous-generation columns under boards stored before #143', async () => {
    await withIsolatedDb(async (handle, url) => {
      // The database as 0000_init left it, with drizzle's record of that migration.
      const client = new pg.Client({ connectionString: url });
      await client.connect();
      try {
        const init = readFileSync(`${migrationsFolder}/0000_init.sql`, 'utf8');
        for (const statement of init.split('--> statement-breakpoint')) {
          await client.query(statement);
        }
        const journal = JSON.parse(
          readFileSync(`${migrationsFolder}/meta/_journal.json`, 'utf8'),
        ) as { entries: { tag: string; when: number }[] };
        await client.query('CREATE SCHEMA drizzle');
        await client.query(
          'CREATE TABLE drizzle.__drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint)',
        );
        await client.query(
          'INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES ($1, $2)',
          ['init', journal.entries[0]?.when],
        );
        // A board compacted by the old code: a snapshot, and one row after it.
        const doc = new Y.Doc();
        doc.getText('t').insert(0, 'before');
        const snapshot = Y.encodeStateAsUpdate(doc);
        const sv = Y.encodeStateVector(doc);
        doc.getText('t').insert(6, ' after');
        const { rows } = await client.query<{ id: string }>(
          "INSERT INTO boards (slug, display_name, last_seq) VALUES ('old', 'Old', 2) RETURNING id",
        );
        const id = rows[0]?.id as string;
        await client.query(
          'INSERT INTO board_snapshots (board_id, state, upto_seq) VALUES ($1, $2, 1)',
          [id, Buffer.from(snapshot)],
        );
        await client.query('INSERT INTO board_updates (seq, board_id, update) VALUES (2, $1, $2)', [
          id,
          Buffer.from(Y.encodeStateAsUpdate(doc, sv)),
        ]);

        await migrateDb(handle);

        expect(await appliedMigrations(url)).toBe(journalMigrations());
        const { rows: columns } = await client.query<{ name: string; nullable: string }>(
          `SELECT column_name AS name, is_nullable AS nullable FROM information_schema.columns
           WHERE table_name = 'board_snapshots' AND column_name LIKE 'previous%' ORDER BY 1`,
        );
        expect(columns).toEqual([
          { name: 'previous_for_seq', nullable: 'YES' },
          { name: 'previous_state', nullable: 'YES' },
          { name: 'previous_upto_seq', nullable: 'YES' },
        ]);
        const text = async () => {
          const loaded = new Y.Doc();
          Y.applyUpdate(loaded, (await loadBoardState(handle.db, id)).update);
          return loaded.getText('t').toString();
        };
        expect(await text()).toBe('before after');
        // The old code's upsert, which names none of the new columns, still works.
        await client.query(
          `INSERT INTO board_snapshots (board_id, state, upto_seq) VALUES ($1, $2, 1)
           ON CONFLICT (board_id) DO UPDATE SET state = excluded.state, upto_seq = excluded.upto_seq`,
          [id, Buffer.from(snapshot)],
        );
        await expect(compact(handle.db, id)).resolves.toMatchObject({ rows: 1 });
        expect(await text()).toBe('before after');
      } finally {
        await client.end();
      }
    });
  });
});
