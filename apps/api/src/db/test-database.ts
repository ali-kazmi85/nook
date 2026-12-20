import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { driverFor } from './client';
import { migrationsFolder } from './migrate';

/**
 * The database the integration tests may use: DATABASE_URL, but only when it points
 * at localhost (local Docker, CI service). A Neon URL is never migrated or written by tests.
 */
export function testDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const url = env.DATABASE_URL;
  return url && driverFor(url) === 'node-postgres' ? url : undefined;
}

/**
 * Creates an empty database next to the test database, passes its URL to `use`,
 * and drops it afterwards. For tests that need an unmigrated schema.
 */
/**
 * A Vitest timeout for a test that runs in a database of its own. Creating one copies a
 * template and dropping it forces a checkpoint, which waits for every dirty page to be
 * written: well under a second alone, past 30 s once while another full test run shared
 * the machine and its disk (#205).
 */
export const FRESH_DATABASE_TEST_TIMEOUT_MS = 120_000;

export async function withFreshDatabase(
  testUrl: string,
  use: (url: string) => Promise<void>,
): Promise<void> {
  const name = `nook_fresh_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Client({ connectionString: testUrl });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${name}`);
    const url = new URL(testUrl);
    url.pathname = `/${name}`;
    try {
      await use(url.toString());
    } finally {
      await dropWhenIdle(admin, name);
    }
  } finally {
    await admin.end();
  }
}

/**
 * Drops a database once its sessions are gone. A closed pool's sockets can take a
 * moment to disconnect, and `WITH (FORCE)` would kill them mid-close, surfacing
 * as unhandled 57P01 errors on clients that no longer have listeners.
 */
async function dropWhenIdle(admin: pg.Client, name: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await admin.query(`DROP DATABASE ${name}`);
      return;
    } catch (error) {
      // 55006 object_in_use: a session is still disconnecting.
      if ((error as { code?: string }).code !== '55006' || attempt >= 100) throw error;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
}

/** Number of applied migrations in a database, and whether the schema exists. */
export async function appliedMigrations(url: string): Promise<number> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query('SELECT 1 FROM board_updates LIMIT 1');
    const { rows } = await client.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations',
    );
    return rows[0]?.n ?? 0;
  } finally {
    await client.end();
  }
}

/** Number of migrations in apps/api/drizzle, per drizzle's journal. */
export function journalMigrations(): number {
  const journal = JSON.parse(readFileSync(`${migrationsFolder}/meta/_journal.json`, 'utf8')) as {
    entries: unknown[];
  };
  return journal.entries.length;
}

/**
 * Brings an empty database to the state 0000_init left it in, with drizzle's
 * record of that one migration, so the next migrator run has 0001 (an
 * `ALTER TABLE board_snapshots`) left to apply.
 */
export async function migrateToInit(client: pg.Client): Promise<void> {
  const init = readFileSync(`${migrationsFolder}/0000_init.sql`, 'utf8');
  for (const statement of init.split('--> statement-breakpoint')) {
    await client.query(statement);
  }
  const journal = JSON.parse(readFileSync(`${migrationsFolder}/meta/_journal.json`, 'utf8')) as {
    entries: { when: number }[];
  };
  await client.query('CREATE SCHEMA drizzle');
  await client.query(
    'CREATE TABLE drizzle.__drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint)',
  );
  await client.query(
    'INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES ($1, $2)',
    ['init', journal.entries[0]?.when],
  );
}

/**
 * Opens a session that reads `board_snapshots` in a transaction it leaves open,
 * like a long app transaction: it holds ACCESS SHARE, which conflicts with the
 * ACCESS EXCLUSIVE lock an `ALTER TABLE board_snapshots` needs. `end()` it to let go.
 */
export async function holdSnapshotsTableLock(url: string): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  await client.query('BEGIN');
  await client.query('SELECT 1 FROM board_snapshots LIMIT 1');
  return client;
}

/** Names of the `board_snapshots` columns 0001_snapshot_previous adds that exist. */
export async function previousGenerationColumns(client: pg.Client): Promise<string[]> {
  const { rows } = await client.query<{ name: string }>(
    `SELECT column_name AS name FROM information_schema.columns
     WHERE table_name = 'board_snapshots' AND column_name LIKE 'previous%' ORDER BY 1`,
  );
  return rows.map((r) => r.name);
}

/**
 * How long a test waits for a migrator that should give up on a timeout of its own (a
 * few hundred ms, or a 2.5 s backstop) before calling it hung: room for a machine shared
 * with other test runs (#205). A migrator blocked for good still never settles.
 */
export const GIVE_UP_WITHIN_MS = 15_000;

/**
 * `promise`, or a rejection if it hasn't settled within `ms`: a migrator that
 * hangs then fails the test's assertion instead of its timeout.
 */
export function settleWithin<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`still running after ${ms} ms`)), ms);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}
