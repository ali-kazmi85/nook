import type { ClientMetrics } from '@nook/shared';
import { createMetricsReporter, landedOnBoard } from './metrics';

/** Where production builds send the client metrics (ADR observability, #27). */
export const METRICS_URL = '/api/metrics';

function send(metrics: ClientMetrics): void {
  if (import.meta.env.DEV) {
    console.info('[nook] metrics', metrics);
    return;
  }
  // A string goes as text/plain, which a beacon may send without a preflight. A full
  // beacon queue refuses it (false); losing one report is fine.
  navigator.sendBeacon(METRICS_URL, JSON.stringify(metrics));
}

/** Whether this page's navigation landed on the board it shows now (not the landing page). */
function openedOnBoard(): boolean {
  const [navigation] = performance.getEntriesByType('navigation');
  return (
    navigation !== undefined && landedOnBoard(new URL(navigation.name).pathname, location.pathname)
  );
}

function onPageHidden(flush: () => void): () => void {
  const onVisibility = () => {
    if (document.visibilityState === 'hidden') flush();
  };
  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('pagehide', flush);
  return () => {
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('pagehide', flush);
  };
}

/** The page's one reporter, shared by every board it opens. */
export const metrics = createMetricsReporter({
  send,
  now: () => performance.now(),
  openedOnBoard,
  onPageHidden,
});
