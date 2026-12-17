import { createDb } from '../db/client';
import { createRateLimiterFromEnv, WS_CONNECTIONS_PER_IP } from '../rate-limit';
import { createBusFromEnv } from './bus';
import {
  createSyncGateway,
  MAX_SOCKETS_PER_IP,
  type GatewayOptions,
  type SyncGateway,
} from './gateway';
import { createSocketSlotsFromEnv } from './socket-slots';
import { createDbStore } from './store';

/**
 * The gateway wired to `DATABASE_URL` and (optionally) `REDIS_URL`. Without a
 * database there is nowhere to persist updates, so sync is disabled (null).
 * Closing the gateway also closes its database, bus, rate-limit and socket-slot
 * connections.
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
  const connectionLimiter = createRateLimiterFromEnv(WS_CONNECTIONS_PER_IP, 'ws', env);
  const socketSlots = createSocketSlotsFromEnv(MAX_SOCKETS_PER_IP, env);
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
    },
  };
}
