import { useSyncExternalStore } from 'react';

export type Route = { name: 'landing' } | { name: 'board'; slug: string };

const BOARD_PATH = /^\/b\/([^/]+)\/?$/;

/** Maps a pathname to a route (ADR client architecture: `/` landing, `/b/:slug` board). */
export function matchRoute(pathname: string): Route {
  const match = BOARD_PATH.exec(pathname);
  if (!match?.[1]) return { name: 'landing' };
  try {
    return { name: 'board', slug: decodeURIComponent(match[1]) };
  } catch {
    return { name: 'landing' };
  }
}

export function boardPath(slug: string): string {
  return `/b/${encodeURIComponent(slug)}`;
}

const NAVIGATE_EVENT = 'nook:navigate';

export function navigate(path: string): void {
  window.history.pushState(null, '', path);
  window.dispatchEvent(new Event(NAVIGATE_EVENT));
}

function subscribe(onChange: () => void): () => void {
  window.addEventListener('popstate', onChange);
  window.addEventListener(NAVIGATE_EVENT, onChange);
  return () => {
    window.removeEventListener('popstate', onChange);
    window.removeEventListener(NAVIGATE_EVENT, onChange);
  };
}

export function usePathname(): string {
  return useSyncExternalStore(subscribe, () => window.location.pathname);
}
