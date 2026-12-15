import { createDb } from './client';
import { migrateDb } from './migrate';
import { testDatabaseUrl } from './test-database';

/** Applies migrations once before the DB integration tests, against a localhost DB only. */
export default async function setup(): Promise<void> {
  const url = testDatabaseUrl();
  if (!url) return;
  const handle = createDb(url);
  try {
    await migrateDb(handle);
  } finally {
    await handle.close();
  }
}
