import { describe, expect, it } from 'vitest';
import pg from 'pg';
import { createDb, type DbHandle } from './client';
import { MIGRATION_LOCK_KEY, migrateDb } from './migrate';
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
});
