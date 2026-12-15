import { describe, expect, it } from 'vitest';
import { DISPLAY_NAME_KEY, loadDisplayName, saveDisplayName } from './displayName';

class MemoryStorage implements Storage {
  private items = new Map<string, string>();
  get length() {
    return this.items.size;
  }
  clear() {
    this.items.clear();
  }
  getItem(key: string) {
    return this.items.get(key) ?? null;
  }
  key(index: number) {
    return [...this.items.keys()][index] ?? null;
  }
  removeItem(key: string) {
    this.items.delete(key);
  }
  setItem(key: string, value: string) {
    this.items.set(key, value);
  }
}

class BrokenStorage extends MemoryStorage {
  override getItem(): string | null {
    throw new Error('SecurityError');
  }
  override setItem(): void {
    throw new Error('QuotaExceededError');
  }
}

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

  it('returns an empty name when nothing is stored', () => {
    expect(loadDisplayName({ session: new MemoryStorage(), local: new MemoryStorage() })).toBe('');
  });

  it('tolerates missing or failing storage', () => {
    const broken = { session: new BrokenStorage(), local: undefined };
    expect(() => saveDisplayName('Ali', broken)).not.toThrow();
    expect(loadDisplayName(broken)).toBe('');
  });
});
