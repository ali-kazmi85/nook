import { z } from 'zod';

/** Per-IP gateway limits a local server may use instead of the production ones. */
export interface GatewayIpLimits {
  /** Concurrent sockets per client IP (production: `MAX_SOCKETS_PER_IP`). */
  maxSocketsPerIp: number;
  /** WebSocket connections per client IP per minute (production: `WS_CONNECTIONS_PER_IP`). */
  connectionsPerMinute: number;
}

export const TEST_LIMIT_MAX = 10_000;

const limit = z
  .string()
  .regex(/^\d+$/)
  .transform(Number)
  .pipe(z.number().min(1).max(TEST_LIMIT_MAX));

const VARIABLES = {
  maxSocketsPerIp: 'E2E_WS_SOCKETS_PER_IP',
  connectionsPerMinute: 'E2E_WS_CONNECTIONS_PER_MINUTE',
} as const;

/**
 * Raised per-IP limits for the local e2e API server (#96), where every browser context
 * connects from one IP: `E2E_WS_SOCKETS_PER_IP` and `E2E_WS_CONNECTIONS_PER_MINUTE`.
 * Only the local server (`server.ts`) reads them; the Vercel functions don't import
 * this module, so production always has its own limits. Returns the production
 * defaults for any variable left unset, or null when neither is set. Throws, naming the
 * variable, on a value that isn't an integer from 1 to `TEST_LIMIT_MAX`, and on either
 * one set on Vercel (`VERCEL`).
 */
export function testGatewayLimits(
  env: NodeJS.ProcessEnv,
  defaults: GatewayIpLimits,
): GatewayIpLimits | null {
  const set = Object.values(VARIABLES).filter((name) => env[name] !== undefined);
  if (set.length === 0) return null;
  if (env.VERCEL) throw new Error(`${set.join(' and ')} must not be set on Vercel`);
  const read = (key: keyof GatewayIpLimits): number => {
    const name = VARIABLES[key];
    const raw = env[name];
    if (raw === undefined) return defaults[key];
    const parsed = limit.safeParse(raw);
    if (parsed.success) return parsed.data;
    throw new Error(
      `${name} must be an integer from 1 to ${TEST_LIMIT_MAX}, not ${JSON.stringify(raw)}`,
    );
  };
  return {
    maxSocketsPerIp: read('maxSocketsPerIp'),
    connectionsPerMinute: read('connectionsPerMinute'),
  };
}
