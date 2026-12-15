import { driverFor } from './client';

/**
 * The database the integration tests may use: DATABASE_URL, but only when it points
 * at localhost (local Docker, CI service). A Neon URL is never migrated or written by tests.
 */
export function testDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const url = env.DATABASE_URL;
  return url && driverFor(url) === 'node-postgres' ? url : undefined;
}
