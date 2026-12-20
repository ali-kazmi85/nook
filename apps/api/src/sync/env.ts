import { createDb } from '../db/client';
import {
  createCommandRedis,
  createRateLimiterOn,
  quitRedis,
  WS_CONNECTIONS_PER_IP,
} from '../rate-limit';
import { createBusFromEnv } from './bus';
import {
  createSyncGateway,
  MAX_SOCKETS_PER_IP,
  type GatewayOptions,
  type SyncGateway,
} from './gateway';
import { originPolicyFromEnv } from './origin';
import { createSocketSlotsOn } from './socket-slots';
import { createDbStore } from './store';
import type { GatewayIpLimits } from './test-limits';

/** The production per-IP limits (ADR-007, #53). */
export const PRODUCTION_IP_LIMITS: GatewayIpLimits = {
  maxSocketsPerIp: MAX_SOCKETS_PER_IP,
  connectionsPerMinute: WS_CONNECTIONS_PER_IP.limit,
};

/**
 * The gateway wired to `DATABASE_URL` and (optionally) `REDIS_URL`. Without a
 * database there is nowhere to persist updates, so sync is disabled (null).
 * Closing the gateway gives back its socket slots and closes its database, bus and
 * Redis connections. Browser origins are checked against `originPolicy`, by default
 * as `originPolicyFromEnv` reads them (ADR-013). `limits` replaces the per-IP limits; only the local server passes
 * it (`testGatewayLimits`).
 */
export function createGatewayFromEnv(
  env: NodeJS.ProcessEnv,
  {
    limits = PRODUCTION_IP_LIMITS,
    originPolicy,
    ...options
  }: Pick<GatewayOptions, 'trustProxy' | 'waitUntil' | 'originPolicy'> & {
    limits?: GatewayIpLimits;
  } = {},
): SyncGateway | null {
  if (!env.DATABASE_URL) {
    console.log(JSON.stringify({ event: 'sync_disabled', reason: 'DATABASE_URL is not set' }));
    return null;
  }
  const db = createDb(env.DATABASE_URL);
  const bus = createBusFromEnv(env);
  // One connection for the gateway's Redis commands: the limiter and the slots.
  const redis = env.REDIS_URL ? createCommandRedis(env.REDIS_URL) : null;
  const connectionLimiter = createRateLimiterOn(
    redis,
    { ...WS_CONNECTIONS_PER_IP, limit: limits.connectionsPerMinute },
    'ws',
  );
  const socketSlots = createSocketSlotsOn(redis, limits.maxSocketsPerIp);
  const gateway = createSyncGateway({
    bus,
    store: createDbStore(db.db),
    connectionLimiter,
    maxSocketsPerIp: limits.maxSocketsPerIp,
    socketSlots,
    originPolicy: originPolicy ?? originPolicyFromEnv(env),
    ...options,
  });
  return {
    instanceId: gateway.instanceId,
    handleUpgrade: gateway.handleUpgrade,
    async close() {
      await gateway.close();
      await Promise.allSettled([
        bus.close(),
        connectionLimiter.close(),
        socketSlots?.close(),
        db.close(),
      ]);
      // After the slots' last ZREMs; quit waits for their replies.
      if (redis) await quitRedis(redis);
    },
  };
}
