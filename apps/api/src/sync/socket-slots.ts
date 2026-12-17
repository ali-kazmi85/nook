import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import { errorSummary } from '../log';
import { isCommandTimeout } from '../redis';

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
 * How long a claim waits for a connection that is still being set up, such as on
 * a cold instance, before it gives up on Redis for that socket.
 */
export const SOCKET_SLOT_READY_TIMEOUT_MS = 500;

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
  readyTimeoutMs?: number;
  now?: () => number;
  /** Redis failed: a claim is then allowed (the per-instance cap still applies). */
  onError?: (error: unknown) => void;
}

interface Held {
  key: string;
  expiresAt: number;
}

/** ioredis states in which the connection may still become ready. */
const SETTING_UP = new Set(['connecting', 'connect', 'reconnecting']);

/**
 * Waits up to `timeoutMs` for `redis` to become ready, if it is still connecting.
 * Without an offline queue, a command sent before then fails at once.
 */
function whenReady(redis: Redis, timeoutMs: number): Promise<void> {
  if (!SETTING_UP.has(redis.status)) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      redis.off('ready', done);
      redis.off('end', done);
      resolve();
    };
    const timer = setTimeout(done, timeoutMs);
    redis.once('ready', done);
    redis.once('end', done);
  });
}

/**
 * Slots in Redis, keyed `<prefix>:<ip>`. While Redis errors (Upstash also errors
 * once its quota is spent), claims are allowed and not counted across instances,
 * so the per-instance cap is the limit, instead of refusing every connection.
 * The connection belongs to the caller: `close` gives back the slots still held
 * and leaves it open.
 */
export function createRedisSocketSlots(
  redis: Redis,
  {
    limit,
    prefix,
    ttlMs = SOCKET_SLOT_TTL_MS,
    renewWithinMs = SOCKET_SLOT_RENEW_WITHIN_MS,
    readyTimeoutMs = SOCKET_SLOT_READY_TIMEOUT_MS,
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

  /** Members to remove once the connection is ready again (#128), with their keys. */
  const unsentRemovals = new Map<string, string>();

  /**
   * Removes the member of a claim that timed out, behind its EVAL on the connection.
   * If the connection dropped first, the EVAL waits to be resent on the next 'ready'
   * and this ZREM fails at once (no offline queue), so it is sent again on that
   * 'ready', which ioredis emits after resending. A ZREM that times out is itself
   * queued behind the EVAL, and Redis errors on a ready connection are final.
   */
  function forget(key: string, member: string) {
    redis.zrem(key, member).catch((error: unknown) => {
      if (isCommandTimeout(error) || redis.status === 'ready' || redis.status === 'end') return;
      if (unsentRemovals.size === 0) redis.once('ready', resendRemovals);
      unsentRemovals.set(member, key);
    });
  }

  function resendRemovals() {
    const left = [...unsentRemovals];
    unsentRemovals.clear();
    for (const [member, key] of left) forget(key, member);
  }

  function stopRenewing() {
    clearInterval(timer);
    timer = undefined;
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
    if (held.size === 0) stopRenewing();
    // On failure the slot frees itself once it expires.
    redis.zrem(slot.key, member).catch(onError);
  }

  return {
    async claim(ip) {
      const key = `${prefix}:${ip}`;
      const member = randomUUID();
      await whenReady(redis, readyTimeoutMs);
      const t = now();
      let claimed: unknown;
      try {
        claimed = await redis.eval(CLAIM, 1, key, t, limit, t + ttlMs, member, ttlMs);
      } catch (error) {
        onError(error);
        // A claim that timed out may still run once Redis answers again (#128). Its
        // ZREM follows it on the same connection, so the slot doesn't count until expiry.
        if (isCommandTimeout(error)) forget(key, member);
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
      stopRenewing();
      redis.off('ready', resendRemovals);
      unsentRemovals.clear();
      const left = [...held];
      held.clear();
      if (left.length === 0) return;
      // Best effort: a slot this misses frees itself once it expires.
      const pipeline = redis.pipeline();
      for (const [member, slot] of left) pipeline.zrem(slot.key, member);
      await pipeline.exec().catch(onError);
    },
  };
}

/**
 * Slots on `redis`, or null without it: then there is one instance, and the
 * gateway's per-instance cap is the whole cap.
 */
export function createSocketSlotsOn(
  redis: Redis | null,
  limit: number,
  onError: (error: unknown) => void = (error) =>
    console.log(JSON.stringify({ event: 'socket_slots_fallback', ...errorSummary(error) })),
): SocketSlots | null {
  return redis ? createRedisSocketSlots(redis, { limit, prefix: 'ws-open', onError }) : null;
}
