import { outdatedTimeout } from 'y-protocols/awareness';
import { ALONE_PROBE_MS, AWARENESS_PUBLISH_MS, DEFAULT_ROTATE_AFTER_MS } from '../sync/gateway';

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

/**
 * How often an idle participant's presence still changes: y-protocols renews the local
 * state every half `outdatedTimeout` (15 s), even with the cursor still.
 */
export const PRESENCE_RENEW_MS = outdatedTimeout / 2;
/** Clients send presence at most 15 Hz (`PRESENCE_BROADCAST_INTERVAL` in the web app). */
export const CLIENT_PRESENCE_HZ = 15;
/**
 * Upstash commands per WebSocket connection that reaches the end of admission: the
 * connection rate limit's EVAL, the socket slot's claim EVAL and its release ZREM (#53).
 */
export const COMMANDS_PER_CONNECTION = 3;

export interface BoardHourShape {
  participants: number;
  /**
   * Gateway instances the board's sockets are spread over. With 1, the instance is alone
   * and skips PUBLISH apart from its probes (#36).
   */
  instances: number;
  /** Share of the time each participant's presence changes (cursor moving, drawing), 0–1. */
  activeShare: number;
  /** Doc updates each participant sends per minute; a drag sends one per 50 ms. */
  docUpdatesPerMinute: number;
}

export interface BoardHourEstimate {
  presencePublishes: number;
  docPublishes: number;
  probes: number;
  connectionCommands: number;
  /** Upper bound: every connection opens a room on its instance and closes it again. */
  roomCommands: number;
  total: number;
  /** The share of the monthly free quota that 8 such hours use. */
  eightHourShare: number;
}

/**
 * Upstash commands for one hour of one board, following the gateway's own rules (#67):
 * - Alone on one instance, it PUBLISHes nothing but a probe per `ALONE_PROBE_MS`.
 * - Otherwise each instance PUBLISHes every doc update, and presence at most once per
 *   `AWARENESS_PUBLISH_MS`: in each such window where any of its participants' presence
 *   changed (#52). Participants are spread evenly and change independently.
 * - Sockets rotate every `DEFAULT_ROTATE_AFTER_MS`; each connection costs
 *   `COMMANDS_PER_CONNECTION`, and at most opens a room: SUBSCRIBE, hello, a welcome from
 *   each other instance, a catch-up of missed updates and presence, UNSUBSCRIBE.
 */
export function estimateBoardHour(s: BoardHourShape): BoardHourEstimate {
  const seconds = 3600;
  const alone = s.instances === 1;
  const windowSeconds = AWARENESS_PUBLISH_MS / 1000;
  const changesInWindow =
    s.activeShare * Math.min(1, CLIENT_PRESENCE_HZ * windowSeconds) +
    (1 - s.activeShare) * Math.min(1, AWARENESS_PUBLISH_MS / PRESENCE_RENEW_MS);
  const perInstance = s.participants / s.instances;
  const flushesPerSecond = (1 / windowSeconds) * (1 - (1 - changesInWindow) ** perInstance);
  const presencePublishes = alone ? 0 : Math.round(s.instances * flushesPerSecond * seconds);
  const docPublishes = alone ? 0 : s.participants * s.docUpdatesPerMinute * 60;
  const probes = alone ? seconds / (ALONE_PROBE_MS / 1000) : 0;
  const connections = s.participants * Math.ceil((seconds * 1000) / DEFAULT_ROTATE_AFTER_MS);
  const connectionCommands = connections * COMMANDS_PER_CONNECTION;
  const roomCommands = connections * (3 + (alone ? 0 : s.instances - 1 + 2));
  const total = presencePublishes + docPublishes + probes + connectionCommands + roomCommands;
  return {
    presencePublishes,
    docPublishes,
    probes,
    connectionCommands,
    roomCommands,
    total,
    eightHourShare: (8 * total) / UPSTASH_FREE_COMMANDS_PER_MONTH,
  };
}
