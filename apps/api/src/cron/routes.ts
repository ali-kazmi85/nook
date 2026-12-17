import { createHash, timingSafeEqual } from 'node:crypto';
import { Hono } from 'hono';
import { apiError } from '../http/errors';
import type { CompactIdleResult } from './compact-idle';

/** Shorter secrets count as unset: Vercel recommends at least 16 random characters. */
export const MIN_CRON_SECRET_LENGTH = 16;

export interface CronDeps {
  /** `CRON_SECRET`: Vercel sends it as `Authorization: Bearer <secret>` on scheduled calls. */
  secret: string | undefined;
  /** Null when there's no database. */
  compactIdle: (() => Promise<CompactIdleResult>) | null;
}

const digest = (value: string) => createHash('sha256').update(value).digest();

/** Constant-time check of an `Authorization` header against `Bearer <secret>`. */
export function bearerMatches(header: string | undefined, secret: string): boolean {
  return timingSafeEqual(digest(header ?? ''), digest(`Bearer ${secret}`));
}

/**
 * Vercel Schedule targets (`scripts/vercel-output-plan.mjs`). They refuse to run until
 * `CRON_SECRET` is configured, and only for callers that present it, so nobody else
 * can trigger the work.
 */
export function cronRoutes(deps: () => CronDeps) {
  const app = new Hono();

  app.get('/compact', async (c) => {
    c.header('Cache-Control', 'no-store');
    // Hono also routes HEAD here; only GET, the method Vercel Schedules use, runs the job.
    if (c.req.method !== 'GET') return apiError(c, 404, 'not_found', 'Not found.');
    const { secret, compactIdle } = deps();
    if (!secret || secret.length < MIN_CRON_SECRET_LENGTH) {
      return apiError(c, 503, 'unavailable', 'Scheduled jobs are not configured.');
    }
    if (!bearerMatches(c.req.header('authorization'), secret)) {
      return apiError(c, 401, 'unauthorized', 'Unauthorized.');
    }
    if (!compactIdle) return apiError(c, 503, 'unavailable', 'Scheduled jobs are unavailable.');
    return c.json(await compactIdle());
  });

  return app;
}
