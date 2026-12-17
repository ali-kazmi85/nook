import { errorSummary } from '../log';
import type { Bus, BusHandler, Unsubscribe } from './bus';

/** Backoff for a room retrying its bus subscription in the background (#106). */
export interface BusRetry {
  /** The wait before the first retry; each later one waits twice as long... */
  initialMs: number;
  /** ...up to this. */
  maxMs: number;
}

/**
 * 0.5 s, 1 s, 2 s, 4 s, then every 5 s. While Redis is down a retry fails at once
 * without touching the network, so the cap only bounds how long a room stays on its
 * own after Redis is back.
 */
export const BUS_SUBSCRIBE_RETRY: BusRetry = { initialMs: 500, maxMs: 5_000 };

/** How long to wait before retry number `attempt` (1-based). */
export function busRetryDelayMs(attempt: number, { initialMs, maxMs }: BusRetry): number {
  return Math.min(maxMs, initialMs * 2 ** Math.max(0, attempt - 1));
}

export interface BusLinkOptions {
  bus: Bus;
  channel: string;
  onMessage: BusHandler;
  /** The bus subscribed to the channel again after losing it, e.g. a Redis reconnect (#90). */
  onResubscribed: () => void;
  /** A retry subscribed the channel after the room had fallen back to local delivery. */
  onRestored: () => void;
  retry: BusRetry;
  log: (event: Record<string, unknown>) => void;
}

/**
 * A room's subscription to its board channel (#106). When SUBSCRIBE fails, e.g.
 * while Redis is unreachable, the room falls back to local delivery: its own
 * sockets still reach each other through the room, and every update is still
 * stored, but other instances don't hear from it. The link keeps retrying with
 * backoff, and once a retry succeeds the room catches up through `onRestored`.
 */
export class BusLink {
  private readonly options: BusLinkOptions;
  private unsubscribe: Unsubscribe | null = null;
  /** The SUBSCRIBE in flight, or the last one. Never rejects unless logging throws. */
  private attempt: Promise<boolean> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private failures = 0;
  private closed = false;

  constructor(options: BusLinkOptions) {
    this.options = options;
  }

  /**
   * Subscribes. Resolves to true once subscribed, or to false when SUBSCRIBE failed
   * and the room runs locally while the link retries in the background.
   */
  start(): Promise<boolean> {
    const { bus, channel, onMessage, onResubscribed } = this.options;
    const attempt = bus
      .subscribe(channel, onMessage, () => {
        if (!this.closed) onResubscribed();
      })
      .then(
        (unsubscribe) => this.subscribed(unsubscribe),
        (error: unknown) => this.failed(error),
      );
    this.attempt = attempt;
    return attempt;
  }

  /** Stops retrying and unsubscribes, after any SUBSCRIBE in flight has settled. */
  async close(): Promise<void> {
    this.closed = true;
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    await this.attempt?.catch(() => undefined);
    const unsubscribe = this.unsubscribe;
    this.unsubscribe = null;
    await unsubscribe?.().catch(() => undefined);
  }

  private subscribed(unsubscribe: Unsubscribe): boolean {
    this.unsubscribe = unsubscribe;
    if (this.closed) return false;
    const attempts = this.failures;
    this.failures = 0;
    if (attempts > 0) {
      this.options.log({ event: 'bus_resubscribed', after_fallback: true, attempts });
      this.options.onRestored();
    }
    return true;
  }

  private failed(error: unknown): boolean {
    if (this.closed) return false;
    this.failures += 1;
    const retryMs = busRetryDelayMs(this.failures, this.options.retry);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      // A failure is handled in `failed`; only a throwing log sink could reject.
      this.start().catch(() => undefined);
    }, retryMs);
    const { log } = this.options;
    log({
      event: 'bus_subscribe_fail',
      attempt: this.failures,
      retry_ms: retryMs,
      ...errorSummary(error),
    });
    if (this.failures === 1) log({ event: 'bus_fallback_local', retry_ms: retryMs });
    return false;
  }
}
