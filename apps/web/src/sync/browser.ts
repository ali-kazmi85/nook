import type { SyncEnvironment, SyncSocket } from './syncProvider';

/** The gateway's WebSocket URL for a board, on the page's own host (`/api/sync/:slug`). */
export function syncUrl(slug: string, page: Pick<Location, 'href'>): string {
  const url = new URL(`/api/sync/${encodeURIComponent(slug)}`, page.href);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.href;
}

export const createBrowserSocket = (url: string): SyncSocket => new WebSocket(url);

/** `navigator.onLine` and the window's `online`/`offline` and `visibilitychange` events. */
export const browserEnvironment: SyncEnvironment = {
  isOnline: () => navigator.onLine,
  watch({ online, offline, visible }) {
    const onVisibility = () => {
      if (document.visibilityState === 'visible') visible();
    };
    window.addEventListener('online', online);
    window.addEventListener('offline', offline);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('online', online);
      window.removeEventListener('offline', offline);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  },
};
