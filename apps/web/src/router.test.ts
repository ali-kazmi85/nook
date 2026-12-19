import { afterEach, describe, expect, it, vi } from 'vitest';
import { boardPath, matchRoute, resolveLocation } from './router';

describe('matchRoute', () => {
  it.each([
    ['/', { name: 'landing' }],
    ['/b/design-sync', { name: 'board', slug: 'design-sync' }],
    ['/b/design-sync/', { name: 'board', slug: 'design-sync' }],
    ['/b/%E0%A4%B9%E0%A4%BF', { name: 'board', slug: 'हि' }],
    ['/b/', { name: 'landing' }],
    ['/b/a/b', { name: 'landing' }],
    ['/b/%E0%A4', { name: 'landing' }],
    ['/elsewhere', { name: 'landing' }],
  ])('%s', (pathname, route) => {
    expect(matchRoute(pathname)).toEqual(route);
  });
});

describe('boardPath', () => {
  it('encodes the slug and round-trips through matchRoute', () => {
    expect(boardPath('design-sync')).toBe('/b/design-sync');
    expect(matchRoute(boardPath('हिन्दी-टीम'))).toEqual({ name: 'board', slug: 'हिन्दी-टीम' });
  });
});

describe('resolveLocation', () => {
  it.each([
    ['/', { name: 'landing' }, null],
    ['/b/design-sync', { name: 'board', slug: 'design-sync' }, null],
    ['/b/Design-Sync', { name: 'board', slug: 'design-sync' }, '/b/design-sync'],
    ['/b/design-sync/', { name: 'board', slug: 'design-sync' }, '/b/design-sync'],
    ['/b/Design%20%20Sync', { name: 'board', slug: 'design-sync' }, '/b/design-sync'],
    [boardPath('हिन्दी-टीम'), { name: 'board', slug: 'हिन्दी-टीम' }, null],
    ['/b/!!!', { name: 'landing' }, '/'],
    ['/b/', { name: 'landing' }, '/'],
    ['/elsewhere', { name: 'landing' }, '/'],
    // Vitest runs in dev mode, where the style guide is enabled.
    ['/_styleguide', { name: 'styleguide' }, null],
    ['/b/_styleguide', { name: 'board', slug: 'styleguide' }, '/b/styleguide'],
  ])('%s', (pathname, route, redirect) => {
    expect(resolveLocation(pathname)).toEqual({ route, redirect });
  });
});

describe('the style guide route', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  /** The router as a build with these env values sees it: the flag is read at import. */
  async function routerWith(dev: boolean, styleguide: string | undefined) {
    vi.stubEnv('DEV', dev);
    vi.stubEnv('VITE_STYLEGUIDE', styleguide);
    vi.resetModules();
    return import('./router');
  }

  const LANDING = { route: { name: 'landing' }, redirect: '/' };
  const GUIDE = { route: { name: 'styleguide' }, redirect: null };
  const FLAGS: { dev: boolean; styleguide: string | undefined; enabled: boolean }[] = [
    { dev: true, styleguide: undefined, enabled: true },
    { dev: true, styleguide: 'false', enabled: true },
    { dev: false, styleguide: 'true', enabled: true },
    { dev: false, styleguide: undefined, enabled: false },
    { dev: false, styleguide: '', enabled: false },
    { dev: false, styleguide: 'false', enabled: false },
    { dev: false, styleguide: 'TRUE', enabled: false },
    { dev: false, styleguide: '1', enabled: false },
    { dev: false, styleguide: ' true', enabled: false },
  ];
  // Only the exact path is the style guide; near misses are unknown paths.
  const NEAR_MISSES = [
    '/_styleguide/',
    '/_StyleGuide',
    '/_styleguide/x',
    '/styleguide',
    '//_styleguide',
  ];

  it.each(FLAGS)(
    'DEV=$dev VITE_STYLEGUIDE=$styleguide: enabled is $enabled',
    async ({ dev, styleguide, enabled }) => {
      const router = await routerWith(dev, styleguide);
      expect(router.resolveLocation('/_styleguide')).toEqual(enabled ? GUIDE : LANDING);
      for (const path of NEAR_MISSES) expect(router.resolveLocation(path)).toEqual(LANDING);
      // A board named like the route is an ordinary board, flag or not.
      expect(router.resolveLocation('/b/_styleguide')).toEqual({
        route: { name: 'board', slug: 'styleguide' },
        redirect: '/b/styleguide',
      });
      expect(router.resolveLocation('/b/styleguide')).toEqual({
        route: { name: 'board', slug: 'styleguide' },
        redirect: null,
      });
    },
  );
});
