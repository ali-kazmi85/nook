// What `scripts/vercel-output.mjs` emits, as data, so the gating is testable.

/**
 * @typedef {{ name: string, bundle: string, config: Record<string, unknown> }} FunctionPlan
 * @typedef {{ src?: string, dest?: string, handle?: string }} Route
 */

/**
 * The WS gateway (ADR-003) ships to previews only. It has no connection or
 * message rate limits yet, and every frame costs an Upstash command, so it
 * stays out of production until the gateway is hardened (#19). Fails closed:
 * a Vercel build (`VERCEL` set) includes it only for an explicit preview or
 * development environment; local and CI builds (neither set) include it.
 * @param {NodeJS.ProcessEnv} env
 */
export function includesSyncGateway(env) {
  if (env.VERCEL || env.VERCEL_ENV) {
    return env.VERCEL_ENV === 'preview' || env.VERCEL_ENV === 'development';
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
 * @returns {{ functions: FunctionPlan[], routes: Route[] }}
 */
export function outputPlan(env) {
  const sync = includesSyncGateway(env);
  /** @type {FunctionPlan[]} */
  const functions = [{ name: 'api', bundle: 'vercel.mjs', config: {} }];
  if (sync) {
    // ADR-003: Hobby closes connections at 300 s; the gateway rotates at ~280 s.
    functions.push({ name: 'api/sync', bundle: 'vercel-sync.mjs', config: { maxDuration: 300 } });
  }
  return {
    functions,
    routes: [
      { handle: 'filesystem' },
      ...(sync ? [{ src: '^/api/sync/[^/]+/?$', dest: '/api/sync' }] : []),
      { src: '^/api(?:/.*)?$', dest: '/api' },
      { src: '^/(.*)$', dest: '/index.html' },
    ],
  };
}
