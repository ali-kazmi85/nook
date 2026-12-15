// What `scripts/vercel-output.mjs` emits, as data, so it is testable.

/**
 * @typedef {{ name: string, bundle: string, config: Record<string, unknown> }} FunctionPlan
 * @typedef {{ src?: string, dest?: string, handle?: string }} Route
 */

/**
 * Every function runs in the Neon database's region (ADR-008): the Neon project
 * is in aws-us-east-1, whose Vercel region is iad1 (Washington, D.C.). Set per
 * function in `.vc-config.json`, because a prebuilt `.vercel/output` ignores
 * region settings in `vercel.json` (ADR-009).
 */
export const FUNCTION_REGIONS = ['iad1'];

/**
 * The REST function and the WS gateway (ADR-003), in every environment. The
 * gateway used to ship to previews only; #19 added the connection and message
 * rate limits it needed for production.
 * @returns {{ functions: FunctionPlan[], routes: Route[] }}
 */
export function outputPlan() {
  return {
    functions: [
      { name: 'api', bundle: 'vercel.mjs', config: { regions: FUNCTION_REGIONS } },
      // ADR-003: Hobby closes connections at 300 s; the gateway rotates at ~280 s.
      {
        name: 'api/sync',
        bundle: 'vercel-sync.mjs',
        config: { regions: FUNCTION_REGIONS, maxDuration: 300 },
      },
    ],
    routes: [
      { handle: 'filesystem' },
      { src: '^/api/sync/[^/]+/?$', dest: '/api/sync' },
      { src: '^/api(?:/.*)?$', dest: '/api' },
      { src: '^/(.*)$', dest: '/index.html' },
    ],
  };
}
