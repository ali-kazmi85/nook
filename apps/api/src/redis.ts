import type { RedisOptions } from 'ioredis';

/**
 * How long a Redis command waits for its reply before it fails, so its caller takes
 * its fallback (#128). Without it, a connection that still reports ready but carries
 * no bytes (a silent partition, a half-open TCP connection) stalls every command,
 * and with them every upgrade. Redis in `iad1` answers in under 10 ms (T04 spike), so
 * this leaves plenty of room. An upgrade may wait for two commands in a row (the
 * connection limit, then the socket claim alongside the bus subscribe), which keeps a
 * frozen Redis within about 0.5 s, like a refused one (#106).
 */
export const REDIS_COMMAND_TIMEOUT_MS = 250;

/**
 * A connection that receives nothing for this long while commands wait for replies
 * is dropped and reconnected (#128). A timed-out command alone leaves the connection
 * in place, and one that went half-open would never deliver a reply again.
 */
export const REDIS_SOCKET_TIMEOUT_MS = 2_000;

/**
 * The timeouts every Redis connection of the API uses. A disconnect waits as long as
 * a command for Redis to close the connection before dropping it, so closing an
 * instance while Redis doesn't answer takes a moment rather than the socket timeout.
 */
export const REDIS_TIMEOUTS = {
  commandTimeout: REDIS_COMMAND_TIMEOUT_MS,
  socketTimeout: REDIS_SOCKET_TIMEOUT_MS,
  disconnectTimeout: REDIS_COMMAND_TIMEOUT_MS,
} satisfies RedisOptions;

/**
 * Whether `error` is ioredis's `commandTimeout` rejection. Such a command may still
 * reach Redis, and run, once the connection carries bytes again.
 */
export function isCommandTimeout(error: unknown): boolean {
  return error instanceof Error && error.message === 'Command timed out';
}
