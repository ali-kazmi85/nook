import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { createDb, type DbHandle } from './client';
import { MIGRATION_LOCK_KEY, migrateDb, migrationsFolder } from './migrate';
import { testDatabaseUrl } from './test-database';

const databaseUrl = testDatabaseUrl();
const journal = JSON.parse(await readFile(`${migrationsFolder}/meta/_journal.json`, 'utf8')) as {
  entries: unknown[];
};

describe.skipIf(!databaseUrl)('migrateDb (Postgres)', () => {
  let handle: DbHandle;

  beforeAll(() => {
    handle = createDb(databaseUrl as string);
  });

  afterAll(async () => {
    await handle.close();
  });

  it('migrates a fresh database once, even when three migrators race', async () => {
    const name = `nook_migrate_${randomUUID().replaceAll('-', '')}`;
    const admin = new pg.Client({ connectionString: databaseUrl });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${name}`);
    const url = new URL(databaseUrl as string);
    url.pathname = `/${name}`;
    const fresh = createDb(url.toString());
    try {
      await Promise.all([migrateDb(fresh), migrateDb(fresh), migrateDb(fresh)]);
      await migrateDb(fresh);
      const check = new pg.Client({ connectionString: url.toString() });
      await check.connect();
      const { rows } = await check.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations',
      );
      await check.query('SELECT 1 FROM board_updates LIMIT 1');
      await check.end();
      expect(rows[0]?.n).toBe(journal.entries.length);
    } finally {
      await fresh.close();
      await admin.query(`DROP DATABASE ${name}`);
      await admin.end();
    }
  });

  it('waits for another migrator holding the lock', async () => {
    const other = new pg.Client({ connectionString: databaseUrl });
    await other.connect();
    try {
      await other.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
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
