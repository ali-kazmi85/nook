import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app';
import type { Db } from '../db/client';
import { createMemoryRateLimiter } from '../rate-limit';
import { createDbDirectory } from './directory';

/** A Db whose insert hits a conflict and whose select then finds nothing. */
function vanishingDb(): Db {
  const empty = Promise.resolve([]);
  return {
    insert: () => ({ values: () => ({ onConflictDoNothing: () => ({ returning: () => empty }) }) }),
    select: () => ({ from: () => ({ where: () => empty }) }),
  } as unknown as Db;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('createDbDirectory', () => {
  it('keeps the board name out of the error log when a board vanishes after a conflict', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const limiter = () => createMemoryRateLimiter({ limit: 100, windowMs: 60_000 });
    const app = createApp({
      version: 'test',
      boards: () => ({
        directory: createDbDirectory(vanishingDb()),
        requestLimiter: limiter(),
        creationLimiter: limiter(),
        clientIp: () => '203.0.113.1',
      }),
    });

    const res = await app.request('/api/boards', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Secret Plans' }),
    });

    expect(res.status).toBe(500);
    const lines = log.mock.calls.map(([line]) => String(line));
    expect(lines.some((line) => line.includes('"event":"api_error"'))).toBe(true);
    expect(lines.join('\n')).not.toMatch(/secret/i);
  });
});
