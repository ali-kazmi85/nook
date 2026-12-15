import type { Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { ApiError, ApiErrorCodeValue } from '@nook/shared';
import type { RateLimit } from '../rate-limit';

/** Every `/api/*` error has the body `{ error: { code, message } }`. */
export function apiError(
  c: Context,
  status: ContentfulStatusCode,
  code: ApiErrorCodeValue,
  message: string,
) {
  return c.json({ error: { code, message } } satisfies ApiError, status);
}

/**
 * 429 with `Retry-After`. The limiters only say yes or no, so this is the whole
 * window: an upper bound on when the oldest counted hit expires.
 */
export function rateLimited(c: Context, { windowMs }: RateLimit) {
  c.header('Retry-After', String(Math.ceil(windowMs / 1000)));
  return apiError(c, 429, 'rate_limited', 'Too many requests. Try again in a minute.');
}
