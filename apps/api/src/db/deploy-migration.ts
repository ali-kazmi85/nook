/**
 * Whether a build migrates a database, and which one (ADR-010). Vercel production
 * and preview builds migrate their environment's DATABASE_URL_UNPOOLED; builds
 * outside Vercel (local, CI) never touch a remote database.
 *
 * The URL carries a password, so nothing here ever echoes it: reasons, log lines
 * and error messages name the host at most.
 */
export type DeployMigrationPlan =
  | { action: 'migrate'; url: string; host: string; target: 'production' | 'preview' }
  | { action: 'skip'; reason: string }
  | { action: 'fail'; reason: string };

const POSTGRES_PROTOCOLS = new Set(['postgres:', 'postgresql:']);

function postgresHost(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    return POSTGRES_PROTOCOLS.has(parsed.protocol) && parsed.hostname ? parsed.hostname : undefined;
  } catch {
    return undefined;
  }
}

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
  const host = postgresHost(url);
  if (!host) {
    return { action: 'fail', reason: 'DATABASE_URL_UNPOOLED is not a valid postgres:// URL' };
  }
  return { action: 'migrate', url, host, target };
}

/** Build-log line: the decision and the database host, never the credentials. */
export function deployMigrationDecision(plan: DeployMigrationPlan): string {
  if (plan.action !== 'migrate') return `db migrations: ${plan.action} (${plan.reason})`;
  return `db migrations: migrating ${plan.target} database at ${plan.host}`;
}

/**
 * Build-log line for a failed migration. Only the error's code and message are
 * printed (never its properties or cause chain), with the URL and any form of
 * its user info masked in case a driver quoted them.
 */
export function migrationFailure(error: unknown, url: string): string {
  const raw = error instanceof Error ? error.message : String(error);
  const code = (error as { code?: unknown } | null)?.code;
  const secrets = new Set([url]);
  try {
    const { username, password } = new URL(url);
    for (const s of [username, password]) {
      if (!s) continue;
      secrets.add(s);
      try {
        secrets.add(decodeURIComponent(s));
      } catch {
        // A malformed escape: the raw value above is what a driver would quote.
      }
    }
  } catch {
    // An unparsable URL never reaches here: deployMigrationPlan rejects it.
  }
  let message = raw;
  for (const s of [...secrets].sort((a, b) => b.length - a.length)) {
    message = message.replaceAll(s, '***');
  }
  const host = postgresHost(url) ?? 'unknown host';
  return `db migrations: failed at ${host}${typeof code === 'string' ? ` [${code}]` : ''}: ${message}`;
}
