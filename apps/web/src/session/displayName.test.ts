import { describe, expect, it } from 'vitest';
import {
  DISPLAY_NAME_KEY,
  loadDisplayName,
  loadSessionDisplayName,
  saveDisplayName,
} from './displayName';
import { BrokenStorage, MemoryStorage } from '@/test/memoryStorage';

describe('display name storage', () => {
  it('saves to both session and local storage', () => {
    const stores = { session: new MemoryStorage(), local: new MemoryStorage() };
    saveDisplayName('Ali', stores);

    expect(stores.session.getItem(DISPLAY_NAME_KEY)).toBe('Ali');
    expect(stores.local.getItem(DISPLAY_NAME_KEY)).toBe('Ali');
  });

  it("prefers this tab's name over the device default", () => {
    const stores = { session: new MemoryStorage(), local: new MemoryStorage() };
    stores.local.setItem(DISPLAY_NAME_KEY, 'Old');
    expect(loadDisplayName(stores)).toBe('Old');

    stores.session.setItem(DISPLAY_NAME_KEY, 'Tab');
    expect(loadDisplayName(stores)).toBe('Tab');
  });

  it("reads only this tab's name for the session name", () => {
    const stores = { session: new MemoryStorage(), local: new MemoryStorage() };
    stores.local.setItem(DISPLAY_NAME_KEY, 'Old');
    expect(loadSessionDisplayName(stores)).toBe('');

    stores.session.setItem(DISPLAY_NAME_KEY, 'Tab');
    expect(loadSessionDisplayName(stores)).toBe('Tab');
    expect(loadSessionDisplayName({ session: new BrokenStorage(), local: undefined })).toBe('');
  });

  it('treats a stored session name that fails display-name validation as none (#24)', () => {
    const stores = { session: new MemoryStorage(), local: new MemoryStorage() };
    for (const bad of ['x'.repeat(33), ' Ali', 'A\u202Eli', 'Ali\u0007', '   ']) {
      stores.session.setItem(DISPLAY_NAME_KEY, bad);
      expect(loadSessionDisplayName(stores), JSON.stringify(bad)).toBe('');
    }
    stores.session.setItem(DISPLAY_NAME_KEY, '<b>Ali</b>');
    expect(loadSessionDisplayName(stores)).toBe('<b>Ali</b>');
  });

  it('returns an empty name when nothing is stored', () => {
    expect(loadDisplayName({ session: new MemoryStorage(), local: new MemoryStorage() })).toBe('');
  });

  it('tolerates missing or failing storage', () => {
    const broken = { session: new BrokenStorage(), local: undefined };
    expect(() => saveDisplayName('Ali', broken)).not.toThrow();
    expect(loadDisplayName(broken)).toBe('');
  });
});
