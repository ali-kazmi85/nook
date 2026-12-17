// What `scripts/vercel-output.mjs` emits, as data, so the gating is testable.
import { SPA_PATHS, SPA_SECURITY_HEADERS } from './security-headers.mjs';

/**
 * @typedef {{ name: string, bundle: string, config: Record<string, unknown> }} FunctionPlan
 * @typedef {{ src?: string, dest?: string, handle?: string, headers?: Record<string, string>, continue?: boolean }} Route
 * @typedef {{ path: string, schedule: string }} Cron
 */

/**
 * Vercel Schedules (Build Output API `crons`, ADR-004). Hobby allows at most one run
 * a day per job and fires it at some point within the scheduled hour. Vercel sends
 * `Authorization: Bearer $CRON_SECRET`, and the endpoint refuses to run until that
 * variable is set. Schedules only run on production deployments.
 * @type {Cron[]}
 */
export const CRONS = [{ path: '/api/cron/compact', schedule: '0 4 * * *' }];

/**
 * Every function runs in the Neon database's region (ADR-008): the Neon project
 * is in aws-us-east-1, whose Vercel region is iad1 (Washington, D.C.). Set per
 * function in `.vc-config.json`, because a prebuilt `.vercel/output` ignores
 * region settings in `vercel.json` (ADR-009).
 */
export const FUNCTION_REGIONS = ['iad1'];

/** The REST function's limit, in seconds (Hobby allows up to 300). */
export const API_MAX_DURATION_S = 120;

/** Vercel environments whose builds ship the WS gateway. */
const GATEWAY_ENVIRONMENTS = ['production', 'preview', 'development'];

/**
 * Whether the build ships the WS gateway (ADR-003). Production joined preview and
 * development in #67, once awareness coalescing (#52), the single-instance PUBLISH
 * skip (#36) and the cross-instance concurrent-socket cap (#53) protected the shared
 * Upstash quota. Still fails closed: a Vercel build (`VERCEL` set) with an unknown or
 * unset `VERCEL_ENV` leaves it out. Local and CI builds (neither set) include it. The
 * web build reads the same gate (`apps/web/vite.config.ts`), so the client only
 * connects where the gateway ships.
 * @param {NodeJS.ProcessEnv} env
 */
export function includesSyncGateway(env) {
  if (env.VERCEL || env.VERCEL_ENV) {
    return GATEWAY_ENVIRONMENTS.includes(env.VERCEL_ENV ?? '');
  }
  return true;
}

/**
 * Build-log line recording the gate decision and its input.
 * @param {NodeJS.ProcessEnv} env
 */
export function syncGatewayDecision(env) {
  const verdict = includesSyncGateway(env) ? 'included' : 'excluded';
  const input = env.VERCEL_ENV ? `VERCEL_ENV=${env.VERCEL_ENV}` : 'VERCEL_ENV unset';
  return `sync gateway: ${verdict} (${input}${env.VERCEL ? ', VERCEL set' : ''})`;
}

/**
 * @param {NodeJS.ProcessEnv} env
 * @returns {{ functions: FunctionPlan[], routes: Route[], crons: Cron[] }}
 */
export function outputPlan(env) {
  const sync = includesSyncGateway(env);
  /** @type {FunctionPlan[]} */
  // Pinned rather than left to the platform default: the daily compaction (ADR-004)
  // stops starting work after 60 s, and its last board needs time to finish.
  const functions = [
    {
      name: 'api',
      bundle: 'vercel.mjs',
      config: { regions: FUNCTION_REGIONS, maxDuration: API_MAX_DURATION_S },
    },
  ];
  if (sync) {
    // ADR-003: Hobby closes connections at 300 s; the gateway rotates at ~280 s.
    functions.push({
      name: 'api/sync',
      bundle: 'vercel-sync.mjs',
      config: { regions: FUNCTION_REGIONS, maxDuration: 300 },
    });
  }
  return {
    functions,
    routes: [
      // Pages and assets get the security headers (PRD 5.4); the API sets its own.
      { src: SPA_PATHS, headers: { ...SPA_SECURITY_HEADERS }, continue: true },
      { handle: 'filesystem' },
      ...(sync ? [{ src: '^/api/sync/[^/]+/?$', dest: '/api/sync' }] : []),
      { src: '^/api(?:/.*)?$', dest: '/api' },
      { src: '^/(.*)$', dest: '/index.html' },
    ],
    crons: CRONS,
  };
}
