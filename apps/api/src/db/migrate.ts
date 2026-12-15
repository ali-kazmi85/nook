import { fileURLToPath } from 'node:url';
import { migrate as migrateNeon } from 'drizzle-orm/neon-serverless/migrator';
import type { NeonDatabase } from 'drizzle-orm/neon-serverless';
import { migrate as migrateNodePg } from 'drizzle-orm/node-postgres/migrator';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { DbHandle } from './client';
import type * as schema from './schema';

export const migrationsFolder = fileURLToPath(new URL('../../drizzle', import.meta.url));

/** Applies pending migrations from apps/api/drizzle. Safe to run repeatedly. */
export async function migrateDb({ db, driver }: DbHandle): Promise<void> {
  if (driver === 'node-postgres') {
    await migrateNodePg(db as NodePgDatabase<typeof schema>, { migrationsFolder });
  } else {
    await migrateNeon(db as NeonDatabase<typeof schema>, { migrationsFolder });
  }
}
