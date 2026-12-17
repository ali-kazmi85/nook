import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { errorSummary } from '../log';

/**
 * Open-socket slots per client IP, shared by every gateway instance (#53). The
 * gateway also caps sockets per IP on each instance; this is the cap across them.
 */
export interface SocketSlots {
  /**
   * Takes one of `ip`'s slots. Resolves to the function that gives it back, or
   * null when the IP already holds the limit. Never rejects.
   */
  claim(ip: string): Promise<(() => void) | null>;
  close(): Promise<void>;
}

/**
 * How long a claimed slot counts without being renewed: past the gateway's 280 s
 * rotation plus ws's 30 s close timeout, so a normal socket is never renewed. A slot
 * held by an instance that died frees itself after this long.
 */
export const SOCKET_SLOT_TTL_MS = 340_000;
/** A slot still held this close to expiry is renewed for another TTL. */
export const SOCKET_SLOT_RENEW_WITHIN_MS = 30_000;

/**
 * Keeps `key` for at least `ttl` ms more, never shortening it: a slot another
 * instance holds may expire later.
 */
const EXTEND = `
local function extend(key, ttl)
  -- PTTL is -1 for a key without expiry, and -2 for a missing one (PEXPIRE: no-op).
  if redis.call('PTTL', key) < tonumber(ttl) then redis.call('PEXPIRE', key, ttl) end
end
`;

/**
 * One sorted set per IP: members are held slots, scored by the time they expire.
 * Expired members (from instances that died) are dropped before counting.
 * ARGV: now, limit, expiresAt, member, ttl.
 */
const CLAIM = `${EXTEND}
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[1])
if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[2]) then return 0 end
redis.call('ZADD', KEYS[1], ARGV[3], ARGV[4])
extend(KEYS[1], ARGV[5])
return 1
`;

/**
 * Pushes the expiry of held slots (KEYS[i] / ARGV[i + 2]) to ARGV[1]. XX: a slot
 * released or expired meanwhile stays gone. ARGV[2]: the key's TTL.
 */
const RENEW = `${EXTEND}
for i, key in ipairs(KEYS) do
  redis.call('ZADD', key, 'XX', ARGV[1], ARGV[i + 2])
  extend(key, ARGV[2])
end
return 1
`;

export interface RedisSocketSlotsOptions {
  limit: number;
  prefix: string;
  ttlMs?: number;
  renewWithinMs?: number;
  now?: () => number;
  /** Redis failed: a claim is then allowed (the per-instance cap still applies). */
  onError?: (error: unknown) => void;
}

interface Held {
  key: string;
  expiresAt: number;
}

/**
 * Slots in Redis, keyed `<prefix>:<ip>`. While Redis errors (Upstash also errors
 * once its quota is spent), claims are allowed and not counted across instances,
 * so the per-instance cap is the limit, instead of refusing every connection.
 */
export function createRedisSocketSlots(
  redis: Redis,
  {
    limit,
    prefix,
    ttlMs = SOCKET_SLOT_TTL_MS,
    renewWithinMs = SOCKET_SLOT_RENEW_WITHIN_MS,
    now = Date.now,
    onError = () => undefined,
  }: RedisSocketSlotsOptions,
): SocketSlots {
  const held = new Map<string, Held>();
  let timer: ReturnType<typeof setInterval> | undefined;

  function renewDue() {
    const t = now();
    const due = [...held].filter(([, slot]) => slot.expiresAt - t <= renewWithinMs);
    if (due.length === 0) return;
    const expiresAt = t + ttlMs;
    for (const [, slot] of due) slot.expiresAt = expiresAt;
    redis
      .eval(
        RENEW,
        due.length,
        ...due.map(([, slot]) => slot.key),
        expiresAt,
        ttlMs,
        ...due.map(([member]) => member),
      )
      .catch(onError);
  }

  function track(member: string, slot: Held) {
    held.set(member, slot);
    // Renew at least twice within the renewal window, so no tick skips past it.
    if (timer) return;
    timer = setInterval(renewDue, renewWithinMs / 2);
    timer.unref();
  }

  function release(member: string) {
    const slot = held.get(member);
    if (!slot) return;
    held.delete(member);
    if (held.size === 0) {
      clearInterval(timer);
      timer = undefined;
    }
    // On failure the slot frees itself once it expires.
    redis.zrem(slot.key, member).catch(onError);
  }

  return {
    async claim(ip) {
      const key = `${prefix}:${ip}`;
      const member = randomUUID();
      const t = now();
      let claimed: unknown;
      try {
        claimed = await redis.eval(CLAIM, 1, key, t, limit, t + ttlMs, member, ttlMs);
      } catch (error) {
        onError(error);
        return () => undefined;
      }
      if (claimed !== 1) return null;
      track(member, { key, expiresAt: t + ttlMs });
      let released = false;
      return () => {
        if (released) return;
        released = true;
        release(member);
      };
    },
    async close() {
      clearInterval(timer);
      timer = undefined;
      held.clear();
      // quit() refuses while disconnected (no offline queue); drop the connection then.
      await redis.quit().catch(() => redis.disconnect());
    },
  };
}

/**
 * Slots in Redis when `REDIS_URL` is set and non-empty. Without Redis there is one
 * instance, and the gateway's per-instance cap is the whole cap (null).
 */
export function createSocketSlotsFromEnv(
  limit: number,
  env: NodeJS.ProcessEnv = process.env,
  onError: (error: unknown) => void = (error) =>
    console.log(JSON.stringify({ event: 'socket_slots_fallback', ...errorSummary(error) })),
): SocketSlots | null {
  if (!env.REDIS_URL) return null;
  // No offline queue: while Redis is unreachable, claims fail fast to the per-instance
  // cap instead of stalling every upgrade. Errors surface through `onError`.
  const redis = new Redis(env.REDIS_URL, { maxRetriesPerRequest: 2, enableOfflineQueue: false });
  redis.on('error', () => undefined);
  return createRedisSocketSlots(redis, {
    limit,
    prefix: 'ws-open',
    onError,
  });
}
