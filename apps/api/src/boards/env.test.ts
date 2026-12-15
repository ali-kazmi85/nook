import { afterEach, describe, expect, it, vi } from 'vitest';
import { lazyBoardsFromEnv } from './env';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('lazyBoardsFromEnv', () => {
  it('is null without a database, logged once', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const boards = lazyBoardsFromEnv({}, { trustProxy: true });

    expect(boards()).toBeNull();
    expect(boards()).toBeNull();
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('creates its dependencies on first use only, then reuses them', () => {
    const boards = lazyBoardsFromEnv(
      { DATABASE_URL: 'postgres://nook:nook@localhost:1/nook' },
      { trustProxy: true },
    );

    const deps = boards();

    expect(deps).not.toBeNull();
    expect(boards()).toBe(deps);
  });
});
