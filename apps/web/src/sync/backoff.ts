/** Delay before the first retry after a connection drops. */
export const RECONNECT_BASE_MS = 500;
/** Longest wait between reconnect attempts (ADR-003 point 5). */
export const RECONNECT_MAX_MS = 10_000;

/**
 * How long to wait before reconnect attempt `failures` (0 after a socket that stayed
 * synced for `STABLE_AFTER_MS` dropped, then 1, 2, … for each attempt in a row that
 * didn't): exponential, capped at 10 s, with jitter so a gateway restart doesn't
 * bring every client back at the same instant. The wait is between half and all
 * of the exponential step.
 */
export function reconnectDelay(failures: number, random: () => number = Math.random): number {
  const step = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** Math.max(0, failures));
  return step / 2 + (random() * step) / 2;
}
