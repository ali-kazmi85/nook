import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { migrate as migrateNeon } from 'drizzle-orm/neon-serverless/migrator';
import type { NeonDatabase } from 'drizzle-orm/neon-serverless';
import { migrate as migrateNodePg } from 'drizzle-orm/node-postgres/migrator';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { DbHandle } from './client';
import type * as schema from './schema';

export const migrationsFolder = fileURLToPath(new URL('../../drizzle', import.meta.url));

/** Advisory lock key that serializes concurrent migrators (e.g. two preview builds). */
export const MIGRATION_LOCK_KEY = 4_400_044;

/**
 * Applies pending migrations from apps/api/drizzle. Safe to run repeatedly, and
 * concurrently: the migrator runs while another pooled connection holds a
 * transaction-scoped advisory lock, so a second run waits and then finds nothing
 * left to apply instead of racing the first one.
 */
export async function migrateDb({ db, driver }: DbHandle): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${MIGRATION_LOCK_KEY})`);
    if (driver === 'node-postgres') {
      await migrateNodePg(db as NodePgDatabase<typeof schema>, { migrationsFolder });
    } else {
      await migrateNeon(db as NeonDatabase<typeof schema>, { migrationsFolder });
    }
  });
}
