import { randomUUID } from 'node:crypto';
import pg from 'pg';

/**
 * Tests against the real gateway need a board in a real database: a local, migrated
 * `DATABASE_URL` (CI provides one). Never a hosted database.
 */
const databaseUrl = process.env.DATABASE_URL;

export const hasLocalDb =
  !!databaseUrl && ['localhost', '127.0.0.1'].includes(new URL(databaseUrl).hostname);

export const NO_DB_REASON = 'needs a local, migrated DATABASE_URL (CI provides one)';

/** Inserts a board with a fresh slug and returns the slug. */
export async function createBoard(): Promise<string> {
  const slug = `e2e-${randomUUID().slice(0, 8)}`;
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    await client.query('INSERT INTO boards (slug, display_name) VALUES ($1, $1)', [slug]);
  } finally {
    await client.end();
  }
  return slug;
}
