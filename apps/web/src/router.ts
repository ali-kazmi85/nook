import { useSyncExternalStore } from 'react';
import { normalizeBoardName } from '@nook/shared';
import { STYLEGUIDE_ENABLED } from '@/styleguide/route';

export type Route = { name: 'landing' } | { name: 'board'; slug: string } | { name: 'styleguide' };

/** The dev-only style guide's path (#2). Not under `/b/`, so no board name reaches it. */
const STYLEGUIDE_PATH = '/_styleguide';

const BOARD_PATH = /^\/b\/([^/]+)\/?$/;

/** Maps a pathname to a route (ADR client architecture: `/` landing, `/b/:slug` board). */
export function matchRoute(pathname: string): Exclude<Route, { name: 'styleguide' }> {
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

export interface ResolvedLocation {
  route: Route;
  /** The canonical path to replace the current one with, when it differs. */
  redirect: string | null;
}

/**
 * Resolves a pathname to the route to render and its canonical path. A board path
 * whose slug isn't normalized (`/b/Design-Sync`) points at the normalized board
 * (ADR-006). Paths that aren't a route, including unusable board names, go to `/`.
 * `/_styleguide` is a route only where the style guide is enabled; production builds
 * drop this check and send it to `/` like any other unknown path.
 */
export function resolveLocation(pathname: string): ResolvedLocation {
  if (STYLEGUIDE_ENABLED && pathname === STYLEGUIDE_PATH) {
    return { route: { name: 'styleguide' }, redirect: null };
  }
  const route = matchRoute(pathname);
  if (route.name === 'board') {
    const name = normalizeBoardName(route.slug);
    if (name.ok) {
      const path = boardPath(name.slug);
      return {
        route: { name: 'board', slug: name.slug },
        redirect: path === pathname ? null : path,
      };
    }
  }
  return { route: { name: 'landing' }, redirect: pathname === '/' ? null : '/' };
}

const NAVIGATE_EVENT = 'nook:navigate';

export function navigate(path: string): void {
  window.history.pushState(null, '', path);
  window.dispatchEvent(new Event(NAVIGATE_EVENT));
}

/** Swaps the current history entry's path, keeping the query and hash. */
export function replacePath(path: string): void {
  const { search, hash } = window.location;
  window.history.replaceState(window.history.state, '', `${path}${search}${hash}`);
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
