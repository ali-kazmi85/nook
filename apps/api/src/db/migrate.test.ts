import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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

describe.skipIf(!databaseUrl)('migrateDb (Postgres)', () => {
  let handle: DbHandle;

  beforeAll(() => {
    handle = createDb(databaseUrl as string);
  });

  afterAll(async () => {
    await handle.close();
  });

  it('migrates a fresh database once, even when three migrators race', async () => {
    await withFreshDatabase(databaseUrl as string, async (url) => {
      const fresh = createDb(url);
      try {
        await Promise.all([migrateDb(fresh), migrateDb(fresh), migrateDb(fresh)]);
        await migrateDb(fresh);
      } finally {
        await fresh.close();
      }
      expect(await appliedMigrations(url)).toBe(journalMigrations());
    });
  });

  it('waits for another migrator holding the lock', async () => {
    const other = await holdMigrationLock(databaseUrl as string);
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

  it('fails with a clear error when the lock is held past the timeout', async () => {
    const other = await holdMigrationLock(databaseUrl as string);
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
