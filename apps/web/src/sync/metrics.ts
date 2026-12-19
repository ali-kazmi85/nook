import { MAX_METRIC_MS, MAX_SYNC_SAMPLES, type ClientMetrics } from '@nook/shared';
import { resolveLocation } from '@/router';
import type { SyncTiming } from './syncProvider';

/**
 * Whether a page whose navigation landed on `navigationPath` still shows that board at
 * `currentPath`. Both go through the router, so a hand-typed link the app replaced with
 * its canonical path (`/b/Team%20Retro` → `/b/team-retro`) counts as opened on it.
 */
export function landedOnBoard(navigationPath: string, currentPath: string): boolean {
  const landed = resolveLocation(navigationPath).route;
  const current = resolveLocation(currentPath).route;
  return landed.name === 'board' && current.name === 'board' && landed.slug === current.slug;
}

export interface MetricsReporterOptions {
  /** Hands one beacon on: to `/api/metrics` in production, to the console in dev. */
  send: (metrics: ClientMetrics) => void;
  /** Ms since the page's navigation started (`performance.now()`). */
  now: () => number;
  /** Whether the page was opened on the board it shows, not navigated to from another page. */
  openedOnBoard: () => boolean;
  /** Calls `flush` when the page is hidden or unloaded; returns a function that stops. */
  onPageHidden: (flush: () => void) => () => void;
}

export interface MetricsReporter {
  /** Records one connection's sync (`SyncProvider`'s `onSynced`). */
  synced(timing: SyncTiming): void;
  /** Sends what was recorded since the last beacon, if anything. */
  flush(): void;
  /**
   * Starts flushing when the page is hidden, for one board's sync session. Returns a
   * function that ends that: the last one to end flushes and stops listening.
   */
  attach(): () => void;
}

const durationMs = (ms: number) => Math.min(MAX_METRIC_MS, Math.max(0, Math.round(ms)));

/**
 * Collects what the client tells `/api/metrics` (#27, PRD §10): the page's load time,
 * each connection's time to sync, and reconnects. The page's first sync goes out at once,
 * with the load time if the tab was opened on the board; later ones are batched until the
 * page is hidden, the board closes, or `MAX_SYNC_SAMPLES` have built up.
 */
export function createMetricsReporter({
  send,
  now,
  openedOnBoard,
  onPageHidden,
}: MetricsReporterOptions): MetricsReporter {
  let syncMs: number[] = [];
  let reconnects = 0;
  let sentAny = false;
  let sessions = 0;
  let stopWatching: () => void = () => undefined;

  const flush = () => {
    if (syncMs.length === 0) return;
    const metrics: ClientMetrics = { syncMs, reconnects };
    syncMs = [];
    reconnects = 0;
    sentAny = true;
    send(metrics);
  };

  return {
    synced({ ms, reconnect }) {
      if (!sentAny && !reconnect) {
        sentAny = true;
        send({
          ...(openedOnBoard() && { loadMs: durationMs(now()) }),
          syncMs: [durationMs(ms)],
          reconnects: 0,
        });
        return;
      }
      syncMs.push(durationMs(ms));
      if (reconnect) reconnects += 1;
      if (syncMs.length >= MAX_SYNC_SAMPLES) flush();
    },
    flush,
    attach() {
      if (sessions === 0) stopWatching = onPageHidden(flush);
      sessions += 1;
      let attached = true;
      return () => {
        if (!attached) return;
        attached = false;
        sessions -= 1;
        if (sessions > 0) return;
        stopWatching();
        flush();
      };
    },
  };
}
