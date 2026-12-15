/** Upstash Redis free tier: 500K commands per month. */
export const UPSTASH_FREE_COMMANDS_PER_MONTH = 500_000;

export interface SessionShape {
  participants: number;
  minutes: number;
  /** Awareness (cursor) messages each participant sends per second while moving. */
  cursorHz: number;
  /** Fraction of the session a participant's cursor is actually moving (0–1). */
  activeShare: number;
  /** Doc updates each participant sends per minute (drags, typing, strokes). */
  docUpdatesPerMinute: number;
  /** Gateway instances the participants are spread over (1..participants). */
  instances: number;
  /** Per-board, per-instance awareness publish cap (ADR-003 coalescing), or null for none. */
  coalesceHz: number | null;
  /** Server-initiated reconnect interval. Each reconnect costs SUBSCRIBE + UNSUBSCRIBE. */
  rotateSeconds: number;
  /** Count every message delivered to a subscribing instance as a command too. */
  countDeliveries: boolean;
}

export interface CommandEstimate {
  awarenessPublishes: number;
  docPublishes: number;
  subscriptionCommands: number;
  deliveries: number;
  total: number;
  /** Sessions like this one that fit in the free tier per month. */
  sessionsPerFreeMonth: number;
}

/** Upstash command count for one session of the given shape (ADR-003 risk). */
export function estimateSessionCommands(s: SessionShape): CommandEstimate {
  const seconds = s.minutes * 60;
  const rawAwarenessPerSecond = s.participants * s.cursorHz * s.activeShare;
  const awarenessPerSecond =
    s.coalesceHz === null
      ? rawAwarenessPerSecond
      : Math.min(rawAwarenessPerSecond, s.coalesceHz * s.instances);
  const awarenessPublishes = Math.round(awarenessPerSecond * seconds);
  const docPublishes = Math.round(s.participants * s.docUpdatesPerMinute * s.minutes);
  const connections = s.participants * Math.max(1, Math.ceil(seconds / s.rotateSeconds));
  const subscriptionCommands = connections * 2;
  // Every instance subscribed to the board receives each publish (its own included).
  const deliveries = s.countDeliveries ? (awarenessPublishes + docPublishes) * s.instances : 0;
  const total = awarenessPublishes + docPublishes + subscriptionCommands + deliveries;
  return {
    awarenessPublishes,
    docPublishes,
    subscriptionCommands,
    deliveries,
    total,
    sessionsPerFreeMonth: Math.floor(UPSTASH_FREE_COMMANDS_PER_MONTH / total),
  };
}
