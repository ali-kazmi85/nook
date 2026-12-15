import { describe, expect, it } from 'vitest';
import { boardPath, matchRoute } from './router';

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
