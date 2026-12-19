import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { clientMetricsSchema, MAX_METRICS_BODY_BYTES, type ClientMetrics } from '@nook/shared';
import { apiError, rateLimited } from '../http/errors';
import { rateLimitKey } from '../http/rate-limit-key';
import type { RateLimit, RateLimiter } from '../rate-limit';

/**
 * Beacons per client IP. Kept in each instance's memory, never Redis: a beacon is only
 * logged, so a per-instance limit is enough, and telemetry spends no Upstash commands.
 */
export const METRICS_BEACONS_PER_IP: RateLimit = { limit: 60, windowMs: 60_000 };

export interface MetricsDeps {
  limiter: RateLimiter;
  /** The client address; counted under `rateLimitKey` (an IPv6 /64, #56). */
  clientIp: (c: Context) => string;
  log?: (line: string) => void;
}

/** `navigator.sendBeacon` sends a string as text/plain; JSON is accepted too. */
const BEACON_CONTENT_TYPE = /^(text\/plain|application\/json)\s*(;|$)/i;

/** The log line for one beacon: its numbers only, never the board, path or address. */
function logLine({ loadMs, syncMs, reconnects }: ClientMetrics): string {
  return JSON.stringify({
    event: 'client_metrics',
    ...(loadMs !== undefined && { load_ms: loadMs }),
    sync_ms: syncMs,
    reconnects,
  });
}

/**
 * `POST /metrics` (#27, PRD §10): a tab's load time, time to sync per connection and
 * reconnect count, which the API logs as `client_metrics` and never stores.
 */
export function metricsRoutes({ limiter, clientIp, log = console.log }: MetricsDeps) {
  const app = new Hono();

  app.post(
    '/',
    async (c, next) => {
      c.header('Cache-Control', 'no-store');
      if (!(await limiter.hit(rateLimitKey(clientIp(c))))) {
        return rateLimited(c, METRICS_BEACONS_PER_IP);
      }
      await next();
    },
    bodyLimit({
      maxSize: MAX_METRICS_BODY_BYTES,
      onError: (c) => apiError(c, 413, 'payload_too_large', 'Request body is too large.'),
    }),
    async (c) => {
      if (!BEACON_CONTENT_TYPE.test(c.req.header('content-type') ?? '')) {
        return apiError(c, 415, 'unsupported_media_type', 'Send the body as JSON.');
      }
      let body: unknown;
      try {
        body = JSON.parse(await c.req.text());
      } catch {
        return apiError(c, 400, 'invalid_request', 'Request body is not valid JSON.');
      }
      const metrics = clientMetricsSchema.safeParse(body);
      if (!metrics.success) {
        return apiError(c, 400, 'invalid_request', 'Expected { syncMs, reconnects, loadMs? }.');
      }
      log(logLine(metrics.data));
      return c.body(null, 204);
    },
  );

  return app;
}
