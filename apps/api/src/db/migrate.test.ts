import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import pg from 'pg';
import { sql } from 'drizzle-orm';
import { createDb, type DbHandle } from './client';
import {
  MIGRATION_DDL_LOCK_TIMEOUT_MS,
  MIGRATION_LOCK_KEY,
  MIGRATION_STATEMENT_TIMEOUT_MS,
  migrateDb,
} from './migrate';
import { compact, loadBoardState } from './repository';
import {
  appliedMigrations,
  holdSnapshotsTableLock,
  journalMigrations,
  migrateToInit,
  previousGenerationColumns,
  GIVE_UP_WITHIN_MS,
  settleWithin,
  testDatabaseUrl,
  withFreshDatabase,
} from './test-database';

const databaseUrl = testDatabaseUrl();

/** A migrations folder under src/db/test-fixtures. */
const fixture = (name: string) =>
  fileURLToPath(new URL(`./test-fixtures/${name}`, import.meta.url));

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

/**
 * Several tests create a database of their own and migrate it, which Postgres does in a
 * fraction of a second alone but can take seconds when other test runs share its
 * container and the CPU (#205): past Vitest's 5 s default.
 */
describe.skipIf(!databaseUrl)('migrateDb (Postgres)', { timeout: 30_000 }, () => {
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
        await migrateToInit(client);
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
  it("sets the default DDL lock and statement bounds on the migrator's session", async () => {
    await withIsolatedDb(async (handle, url) => {
      await migrateDb(handle, { folder: fixture('record-settings') });
      const client = new pg.Client({ connectionString: url });
      await client.connect();
      try {
        const { rows } = await client.query<{ lock: string; statement: string }>(
          'SELECT lock, statement FROM fixture_settings',
        );
        // Postgres shows 5,000 ms and 300,000 ms in its own units.
        expect(MIGRATION_DDL_LOCK_TIMEOUT_MS).toBe(5_000);
        expect(MIGRATION_STATEMENT_TIMEOUT_MS).toBe(300_000);
        expect(rows).toEqual([{ lock: '5s', statement: '5min' }]);
      } finally {
        await client.end();
      }
    });
  });

  it('rolls back every pending migration when a later one times out', async () => {
    await withIsolatedDb(async (handle, url) => {
      const client = new pg.Client({ connectionString: url });
      await client.connect();
      const blocker = new pg.Client({ connectionString: url });
      const state = async () =>
        (
          await client.query<{ first: string | null; journal: number }>(
            `SELECT to_regclass('fixture_first')::text AS first,
                    (SELECT count(*)::int FROM drizzle.__drizzle_migrations) AS journal`,
          )
        ).rows[0];
      try {
        await client.query('CREATE TABLE fixture_blocked (id integer)');
        await blocker.connect();
        await blocker.query('BEGIN');
        await blocker.query('SELECT 1 FROM fixture_blocked');
        // 0000 creates fixture_first; 0001 then waits on fixture_blocked.
        await expect(
          settleWithin(
            migrateDb(handle, {
              folder: fixture('two-pending'),
              ddlLockTimeoutMs: 300,
              statementTimeoutMs: 2_500,
            }),
            GIVE_UP_WITHIN_MS,
          ),
        ).rejects.toThrow('a migration waited over 300 ms for a table lock');
        await blocker.query('ROLLBACK');
        expect(await state()).toEqual({ first: null, journal: 0 });
        await migrateDb(handle, { folder: fixture('two-pending') });
        expect(await state()).toEqual({ first: 'fixture_first', journal: 2 });
      } finally {
        await blocker.end();
        await client.end();
      }
    });
  });

  describe("a migration blocked by another session's table lock (#51)", () => {
    /**
     * A 0000-only database whose 0001 is blocked by an open transaction elsewhere
     * (by default on `board_snapshots`, so its first `ALTER TABLE` waits). Runs
     * `attempt`, then checks nothing was applied, ends the blocking transaction
     * and shows a re-run applies all.
     */
    async function withBlockedMigration(
      attempt: (handle: DbHandle) => Promise<void>,
      block = holdSnapshotsTableLock,
    ) {
      await withIsolatedDb(async (handle, url) => {
        const client = new pg.Client({ connectionString: url });
        await client.connect();
        try {
          await migrateToInit(client);
          const blocker = await block(url);
          try {
            await attempt(handle);
          } finally {
            await blocker.end();
          }
          expect(await appliedMigrations(url)).toBe(1);
          expect(await previousGenerationColumns(client)).toEqual([]);
          const { rows } = await client.query<{ n: number }>(
            // Advisory locks are per database: other test files migrate the shared one.
            `SELECT count(*)::int AS n FROM pg_locks l JOIN pg_database d ON d.oid = l.database
             WHERE l.locktype = 'advisory' AND l.objid = $1 AND d.datname = current_database()`,
            [MIGRATION_LOCK_KEY],
          );
          expect(rows[0]?.n).toBe(0);
          await migrateDb(handle);
          expect(await appliedMigrations(url)).toBe(journalMigrations());
          expect(await previousGenerationColumns(client)).toHaveLength(3);
        } finally {
          await client.end();
        }
      });
    }

    it('gives up after the DDL lock timeout instead of waiting, and applies nothing', async () => {
      await withBlockedMigration(async (handle) => {
        const started = performance.now();
        await expect(
          settleWithin(
            migrateDb(handle, { ddlLockTimeoutMs: 300, statementTimeoutMs: 2_500 }),
            GIVE_UP_WITHIN_MS,
          ),
        ).rejects.toThrow(
          'a migration waited over 300 ms for a table lock another session holds; rolled back, no migration applied',
        );
        expect(performance.now() - started).toBeGreaterThanOrEqual(290);
      });
    });

    it('rolls back the DDL already run when a later statement of the migration times out', async () => {
      // 0001's ALTERs go through; drizzle's journal insert after them waits on SHARE.
      const holdJournalLock = async (url: string) => {
        const client = new pg.Client({ connectionString: url });
        await client.connect();
        await client.query('BEGIN');
        await client.query('LOCK TABLE drizzle.__drizzle_migrations IN SHARE MODE');
        return client;
      };
      await withBlockedMigration(async (handle) => {
        await expect(
          settleWithin(
            migrateDb(handle, { ddlLockTimeoutMs: 300, statementTimeoutMs: 2_500 }),
            GIVE_UP_WITHIN_MS,
          ),
        ).rejects.toThrow('a migration waited over 300 ms for a table lock');
      }, holdJournalLock);
    });

    it('cancels a statement past the statement timeout, and applies nothing', async () => {
      await withBlockedMigration(async (handle) => {
        await expect(
          settleWithin(
            migrateDb(handle, { ddlLockTimeoutMs: 2_500, statementTimeoutMs: 300 }),
            GIVE_UP_WITHIN_MS,
          ),
        ).rejects.toThrow(
          'a migration statement was canceled (statement_timeout 300 ms, or by an operator); rolled back, no migration applied',
        );
      });
    });
  });

  it.each([
    ['applies', false],
    ['times out', true],
  ])('keeps the timeouts off the pool when the migration %s', async (_, blocked) => {
    await withIsolatedDb(async (handle, url) => {
      const client = new pg.Client({ connectionString: url });
      await client.connect();
      try {
        await migrateToInit(client);
        const blocker = blocked ? await holdSnapshotsTableLock(url) : undefined;
        try {
          const run = migrateDb(handle, { ddlLockTimeoutMs: 1_234, statementTimeoutMs: 5_678 });
          await (blocked ? expect(run).rejects.toThrow('1234 ms') : run);
        } finally {
          await blocker?.end();
        }
      } finally {
        await client.end();
      }
      // As many parallel queries as the pool has connections, so every idle one is used.
      const settings = (await Promise.all(
        Array.from({ length: 10 }, () =>
          handle.db.execute(
            sql`SELECT current_setting('lock_timeout') AS lock,
                       current_setting('statement_timeout') AS statement, pg_sleep(0.05)`,
          ),
        ),
      )) as unknown as pg.QueryResult<{ lock: string; statement: string }>[];
      for (const { rows } of settings) {
        expect(rows[0]).toMatchObject({ lock: '0', statement: '0' });
      }
    });
  });
});
