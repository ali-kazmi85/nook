import { randomUUID } from 'node:crypto';
import pg from 'pg';
import * as Y from 'yjs';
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
  const client = localClient();
  await client.connect();
  try {
    await client.query('INSERT INTO boards (slug, display_name) VALUES ($1, $1)', [slug]);
  } finally {
    await client.end();
  }
  return slug;
}

/** A client for the local database only; never a hosted one. */
function localClient(): pg.Client {
  if (!hasLocalDb) throw new Error(NO_DB_REASON);
  return new pg.Client({ connectionString: databaseUrl });
}

/** Appends `update` to a local board's stored updates, as if the gateway had stored it. */
export async function storeUpdate(slug: string, update: Uint8Array): Promise<void> {
  const client = localClient();
  await client.connect();
  try {
    await client.query(
      `INSERT INTO board_updates (board_id, update, origin)
       SELECT id, $2, 'e2e-seed' FROM boards WHERE slug = $1`,
      [slug, Buffer.from(update)],
    );
  } finally {
    await client.end();
  }
}

/** A local board as stored: its snapshot, if any, and every update after it. */
export async function storedBoard(slug: string): Promise<Y.Doc> {
  const client = localClient();
  await client.connect();
  try {
    const { rows } = await client.query<{ data: Buffer }>(
      `SELECT s.state AS data FROM board_snapshots s JOIN boards b ON b.id = s.board_id
       WHERE b.slug = $1
       UNION ALL
       SELECT u.update FROM board_updates u JOIN boards b ON b.id = u.board_id
       LEFT JOIN board_snapshots s ON s.board_id = b.id
       WHERE b.slug = $1 AND u.seq > COALESCE(s.upto_seq, 0)`,
      [slug],
    );
    const doc = new Y.Doc();
    for (const row of rows) Y.applyUpdate(doc, new Uint8Array(row.data));
    return doc;
  } finally {
    await client.end();
  }
}
