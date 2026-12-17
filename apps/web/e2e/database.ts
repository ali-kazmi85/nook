import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { remoteBaseUrl, requestHeaders } from './remote';

/**
 * Tests against the real gateway need a board in a real database: a local, migrated
 * `DATABASE_URL` (CI provides one). Never a hosted database.
 */
const databaseUrl = process.env.DATABASE_URL;

export const hasLocalDb =
  !!databaseUrl && ['localhost', '127.0.0.1'].includes(new URL(databaseUrl).hostname);

/** Whether `createBoard` can make boards: in a local database or a deployed build's. */
export const canCreateBoards = hasLocalDb || remoteBaseUrl !== undefined;

export const NO_DB_REASON = 'needs a local, migrated DATABASE_URL (CI provides one)';

/**
 * Creates a board with a fresh slug and returns the slug: inserted into the local
 * database, or, against a deployed build, created through its boards API.
 */
export async function createBoard(): Promise<string> {
  const slug = `e2e-${randomUUID().slice(0, 8)}`;
  if (remoteBaseUrl) {
    const response = await fetch(new URL('/api/boards', remoteBaseUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...requestHeaders },
      body: JSON.stringify({ name: slug }),
      // A redirect here means protection or routing went wrong: report it, don't follow.
      redirect: 'manual',
    });
    if (response.status !== 201) throw new Error(`creating ${slug}: HTTP ${response.status}`);
    return slug;
  }
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    await client.query('INSERT INTO boards (slug, display_name) VALUES ($1, $1)', [slug]);
  } finally {
    await client.end();
  }
  return slug;
}
