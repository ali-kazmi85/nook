import type { Context } from 'hono';
import { getConnInfo } from '@hono/node-server/conninfo';

/**
 * The client address, for apps served by `@hono/node-server`. With `trustProxy`,
 * the first `x-forwarded-for` entry: only behind a proxy that sets it (Vercel
 * overwrites it with the real client address, ADR-007). Limits count it under
 * `rateLimitKey` (an IPv6 /64, #56).
 */
export function nodeClientIp(trustProxy: boolean): (c: Context) => string {
  return (c) => {
    if (trustProxy) {
      const first = c.req.header('x-forwarded-for')?.split(',')[0]?.trim();
      if (first) return first;
    }
    return getConnInfo(c).remote.address ?? 'unknown';
  };
}
