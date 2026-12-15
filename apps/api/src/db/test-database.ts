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
      await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);
    }
  } finally {
    await admin.end();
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
