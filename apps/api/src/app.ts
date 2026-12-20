import { Hono } from 'hono';
import { secureHeaders } from 'hono/secure-headers';
import type { HealthResponse } from '@nook/shared';
import { boardsRoutes, type BoardsDeps, type OriginCheck } from './boards/routes';
import { cronRoutes, type CronDeps } from './cron/routes';
import { nodeClientIp } from './http/client-ip';
import { apiError } from './http/errors';
import { errorSummary } from './log';
import { METRICS_BEACONS_PER_IP, metricsRoutes, type MetricsDeps } from './metrics/routes';
import { createMemoryRateLimiter } from './rate-limit';
import { SAME_ORIGIN_ONLY } from './sync/origin';

export interface AppOptions {
  version: string;
  /** Reported on `/api/health`: `VERCEL_ENV`, or `local` (the default) off Vercel. */
  environment?: string;
  /** The boards API's dependencies, or null when there's no database (boards then answer 503). */
  boards?: () => BoardsDeps | null;
  /** Which pages may call the boards API (ADR-013, #227); by default only the API's own host. */
  origins?: OriginCheck;
  /** The Vercel Schedule jobs' dependencies; by default they refuse to run (503). */
  cron?: () => CronDeps;
  /** The client metrics beacon's limit and client address (#27); by default, the socket's peer. */
  metrics?: MetricsDeps;
}

const NO_CRON = (): CronDeps => ({ secret: undefined, compactIdle: null });

export function createApp({
  version,
  environment = 'local',
  boards = () => null,
  origins = { policy: SAME_ORIGIN_ONLY, trustProxy: false },
  cron = NO_CRON,
  metrics = {
    limiter: createMemoryRateLimiter(METRICS_BEACONS_PER_IP),
    clientIp: nodeClientIp(false),
  },
}: AppOptions) {
  const app = new Hono().basePath('/api');

  // The API only serves JSON: nothing may load, frame or run from its responses,
  // and board names in URLs never leak through Referer.
  app.use(
    secureHeaders({
      contentSecurityPolicy: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] },
      referrerPolicy: 'no-referrer',
      xFrameOptions: 'DENY',
    }),
  );

  app.get('/health', (c) => c.json({ ok: true, version, environment } satisfies HealthResponse));
  app.route('/boards', boardsRoutes(boards, origins));
  app.route('/cron', cronRoutes(cron));
  app.route('/metrics', metricsRoutes(metrics));

  app.notFound((c) => apiError(c, 404, 'not_found', 'Not found.'));
  // Never the path or query in logs: both can carry a board name.
  app.onError((error, c) => {
    console.log(JSON.stringify({ event: 'api_error', ...errorSummary(error) }));
    return apiError(c, 500, 'internal', 'Something went wrong.');
  });

  return app;
}
