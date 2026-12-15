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

/** Postgres `lock_not_available`: lock_timeout expired. Drizzle wraps driver errors in `cause`. */
function isLockTimeout(error: unknown): boolean {
  const codeOf = (e: unknown) => (e as { code?: unknown } | null)?.code;
  return (
    codeOf(error) === '55P03' || codeOf((error as { cause?: unknown } | null)?.cause) === '55P03'
  );
}

/** How long a migrator waits for another one before failing (and failing the build). */
export const MIGRATION_LOCK_TIMEOUT_MS = 60_000;

/**
 * Applies pending migrations from apps/api/drizzle. Safe to run repeatedly, and
 * concurrently: the migrator runs while another pooled connection holds a
 * transaction-scoped advisory lock, so a second run waits and then finds nothing
 * left to apply instead of racing the first one. A lock held longer than
 * `lockTimeoutMs` (a stuck migration) makes this throw instead of hanging.
 */
export async function migrateDb(
  { db, driver }: DbHandle,
  { lockTimeoutMs = MIGRATION_LOCK_TIMEOUT_MS } = {},
): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.execute(sql.raw(`SET LOCAL lock_timeout = ${Math.trunc(lockTimeoutMs)}`));
    try {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${MIGRATION_LOCK_KEY})`);
    } catch (error) {
      if (!isLockTimeout(error)) throw error;
      throw new Error(
        `another migration has held the migration lock for over ${lockTimeoutMs} ms`,
        { cause: error },
      );
    }
    if (driver === 'node-postgres') {
      await migrateNodePg(db as NodePgDatabase<typeof schema>, { migrationsFolder });
    } else {
      await migrateNeon(db as NeonDatabase<typeof schema>, { migrationsFolder });
    }
  });
}
