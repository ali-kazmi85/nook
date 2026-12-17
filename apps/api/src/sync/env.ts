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
import { createSocketSlotsOn } from './socket-slots';
import { createDbStore } from './store';

/**
 * The gateway wired to `DATABASE_URL` and (optionally) `REDIS_URL`. Without a
 * database there is nowhere to persist updates, so sync is disabled (null).
 * Closing the gateway gives back its socket slots and closes its database, bus and
 * Redis connections.
 */
export function createGatewayFromEnv(
  env: NodeJS.ProcessEnv,
  options: Pick<GatewayOptions, 'trustProxy' | 'waitUntil'> = {},
): SyncGateway | null {
  if (!env.DATABASE_URL) {
    console.log(JSON.stringify({ event: 'sync_disabled', reason: 'DATABASE_URL is not set' }));
    return null;
  }
  const db = createDb(env.DATABASE_URL);
  const bus = createBusFromEnv(env);
  // One connection for the gateway's Redis commands: the limiter and the slots.
  const redis = env.REDIS_URL ? createCommandRedis(env.REDIS_URL) : null;
  const connectionLimiter = createRateLimiterOn(redis, WS_CONNECTIONS_PER_IP, 'ws');
  const socketSlots = createSocketSlotsOn(redis, MAX_SOCKETS_PER_IP);
  const gateway = createSyncGateway({
    bus,
    store: createDbStore(db.db),
    connectionLimiter,
    socketSlots,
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
