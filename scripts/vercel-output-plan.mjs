// What `scripts/vercel-output.mjs` emits, as data, so the gating is testable.

/**
 * @typedef {{ name: string, bundle: string, config: Record<string, unknown> }} FunctionPlan
 * @typedef {{ src?: string, dest?: string, handle?: string }} Route
 */

/**
 * The WS gateway (ADR-003) ships to previews only. It has no connection or
 * message rate limits yet, and every frame costs an Upstash command, so it
 * stays out of production until the gateway is hardened (#19).
 * @param {NodeJS.ProcessEnv} env
 */
export function includesSyncGateway(env) {
  return env.VERCEL_ENV !== 'production';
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
