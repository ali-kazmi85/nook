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

/** The SQLSTATE of a Postgres error. Drizzle wraps driver errors in `cause`. */
function pgCode(error: unknown): unknown {
  const codeOf = (e: unknown) => (e as { code?: unknown } | null)?.code;
  return codeOf(error) ?? codeOf((error as { cause?: unknown } | null)?.cause);
}

/** `lock_not_available`: lock_timeout expired. */
const LOCK_TIMEOUT = '55P03';
/** `query_canceled`: statement_timeout expired, or an operator canceled the query. */
const QUERY_CANCELED = '57014';

/** How long a migrator waits for another one before failing (and failing the build). */
export const MIGRATION_LOCK_TIMEOUT_MS = 60_000;

/**
 * How long one migration statement waits for a table lock. An `ALTER TABLE`
 * waiting for its lock queues every later query on that table behind it, so a
 * long app transaction would stall live traffic as well as the build. Today's
 * migrations take their locks in milliseconds; a timeout fails the build and the
 * deploy is simply re-run.
 */
export const MIGRATION_DDL_LOCK_TIMEOUT_MS = 5_000;

/** How long one migration statement may run, far below Vercel's 45-minute build limit. */
export const MIGRATION_STATEMENT_TIMEOUT_MS = 300_000;

export interface MigrateOptions {
  lockTimeoutMs?: number;
  ddlLockTimeoutMs?: number;
  statementTimeoutMs?: number;
  /** Defaults to apps/api/drizzle; tests point it at a fixture folder. */
  folder?: string;
}

/**
 * Runs drizzle's migrator on a connection of its own, with `lock_timeout` and
 * `statement_timeout` set for that session. drizzle-orm 0.45's migrator
 * applies all pending migrations in one transaction, so a timeout rolls every
 * one of them back (migrate.test.ts checks this with two pending migrations). The
 * connection is destroyed afterwards rather than returned to the pool, so the
 * settings never reach the app's queries.
 */
async function runMigrator(
  { driver, connect }: DbHandle,
  { ddlLockTimeoutMs, statementTimeoutMs, folder }: Required<Omit<MigrateOptions, 'lockTimeoutMs'>>,
): Promise<void> {
  const session = await connect();
  try {
    await session.db.execute(sql.raw(`SET lock_timeout = ${Math.trunc(ddlLockTimeoutMs)}`));
    await session.db.execute(sql.raw(`SET statement_timeout = ${Math.trunc(statementTimeoutMs)}`));
    if (driver === 'node-postgres') {
      await migrateNodePg(session.db as NodePgDatabase<typeof schema>, {
        migrationsFolder: folder,
      });
    } else {
      await migrateNeon(session.db as NeonDatabase<typeof schema>, { migrationsFolder: folder });
    }
  } catch (error) {
    const code = pgCode(error);
    if (code === LOCK_TIMEOUT) {
      throw new Error(
        `a migration waited over ${ddlLockTimeoutMs} ms for a table lock another session holds; rolled back, no migration applied`,
        { cause: error },
      );
    }
    if (code === QUERY_CANCELED) {
      throw new Error(
        `a migration statement was canceled (statement_timeout ${statementTimeoutMs} ms, or by an operator); rolled back, no migration applied`,
        { cause: error },
      );
    }
    throw error;
  } finally {
    session.release(true);
  }
}

/**
 * Applies pending migrations from apps/api/drizzle. Safe to run repeatedly, and
 * concurrently: the migrator runs while another pooled connection holds a
 * transaction-scoped advisory lock, so a second run waits and then finds nothing
 * left to apply instead of racing the first one. A lock held longer than
 * `lockTimeoutMs` (a stuck migration) makes this throw instead of hanging, and so
 * does a migration statement that waits longer than `ddlLockTimeoutMs` for a
 * table lock or runs longer than `statementTimeoutMs`.
 */
export async function migrateDb(
  handle: DbHandle,
  {
    lockTimeoutMs = MIGRATION_LOCK_TIMEOUT_MS,
    ddlLockTimeoutMs = MIGRATION_DDL_LOCK_TIMEOUT_MS,
    statementTimeoutMs = MIGRATION_STATEMENT_TIMEOUT_MS,
    folder = migrationsFolder,
  }: MigrateOptions = {},
): Promise<void> {
  await handle.db.transaction(async (tx) => {
    await tx.execute(sql.raw(`SET LOCAL lock_timeout = ${Math.trunc(lockTimeoutMs)}`));
    try {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${MIGRATION_LOCK_KEY})`);
    } catch (error) {
      if (pgCode(error) !== LOCK_TIMEOUT) throw error;
      throw new Error(
        `another migration has held the migration lock for over ${lockTimeoutMs} ms`,
        { cause: error },
      );
    }
    await runMigrator(handle, { ddlLockTimeoutMs, statementTimeoutMs, folder });
  });
}
