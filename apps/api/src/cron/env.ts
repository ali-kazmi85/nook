import { createDb } from '../db/client';
import { compactIdleBoards, createDbIdleCompactor } from './compact-idle';
import type { CronDeps } from './routes';

const log = (event: Record<string, unknown>) => console.log(JSON.stringify(event));

/**
 * The scheduled jobs wired to `CRON_SECRET` and `DATABASE_URL`. The database is opened
 * on the first authorized run, so unauthorized calls never connect to it.
 */
export function lazyCronFromEnv(env: NodeJS.ProcessEnv): () => CronDeps {
  let compactor: ReturnType<typeof createDbIdleCompactor> | undefined;
  return () => ({
    secret: env.CRON_SECRET,
    compactIdle: env.DATABASE_URL
      ? () => {
          compactor ??= createDbIdleCompactor(createDb(env.DATABASE_URL as string).db);
          return compactIdleBoards(compactor, log);
        }
      : null,
  });
}
