import { describe, expect, it } from 'vitest';
import { syncUrl } from './browser';

describe('syncUrl', () => {
  it('uses ws on http and wss on https, on the page’s host', () => {
    expect(syncUrl('retro', { href: 'http://localhost:4173/b/retro' })).toBe(
      'ws://localhost:4173/api/sync/retro',
    );
    expect(syncUrl('retro', { href: 'https://nook.app/b/retro?x=1' })).toBe(
      'wss://nook.app/api/sync/retro',
    );
  });

  it('percent-encodes slugs outside ASCII', () => {
    expect(syncUrl('हिन्दी-टीम', { href: 'https://nook.app/' })).toBe(
      `wss://nook.app/api/sync/${encodeURIComponent('हिन्दी-टीम')}`,
    );
  });
});
