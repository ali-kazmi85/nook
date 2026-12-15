/**
 * Whether a build migrates a database, and which one (ADR-010). Vercel production
 * and preview builds migrate their environment's DATABASE_URL_UNPOOLED; builds
 * outside Vercel (local, CI) never touch a remote database.
 */
export type DeployMigrationPlan =
  | { action: 'migrate'; url: string; target: 'production' | 'preview' }
  | { action: 'skip'; reason: string }
  | { action: 'fail'; reason: string };

export function deployMigrationPlan(env: NodeJS.ProcessEnv): DeployMigrationPlan {
  if (!env.VERCEL && !env.VERCEL_ENV) {
    return { action: 'skip', reason: 'not a Vercel build (VERCEL and VERCEL_ENV unset)' };
  }
  const target = env.VERCEL_ENV;
  if (target === 'development') {
    return { action: 'skip', reason: 'VERCEL_ENV=development; run `pnpm db:migrate` by hand' };
  }
  if (target !== 'production' && target !== 'preview') {
    return {
      action: 'fail',
      reason: `unknown VERCEL_ENV=${target ?? '(unset)'}; refusing to deploy without migrating`,
    };
  }
  const url = env.DATABASE_URL_UNPOOLED;
  if (!url) {
    return { action: 'fail', reason: `DATABASE_URL_UNPOOLED is not set for ${target}` };
  }
  return { action: 'migrate', url, target };
}

/** Build-log line: the decision and the database host, never the credentials. */
export function deployMigrationDecision(plan: DeployMigrationPlan): string {
  if (plan.action !== 'migrate') return `db migrations: ${plan.action} (${plan.reason})`;
  return `db migrations: migrating ${plan.target} database at ${new URL(plan.url).hostname}`;
}
