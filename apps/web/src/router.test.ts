import { describe, expect, it } from 'vitest';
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
  ])('%s', (pathname, route, redirect) => {
    expect(resolveLocation(pathname)).toEqual({ route, redirect });
  });
});
