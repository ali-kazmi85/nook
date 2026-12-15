import { createDb } from './client';
import { migrateDb } from './migrate';

/** Applies migrations once before the DB integration tests (only when DATABASE_URL is set). */
export default async function setup(): Promise<void> {
  const url = process.env.DATABASE_URL;
  if (!url) return;
  const handle = createDb(url);
  try {
    await migrateDb(handle);
  } finally {
    await handle.close();
  }
}
