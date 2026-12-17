import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../app';
import type { CompactIdleResult } from './compact-idle';
import { bearerMatches, type CronDeps } from './routes';

const SECRET = 'a-long-enough-cron-secret';
const RESULT: CompactIdleResult = { boards: 1, rows: 3, failed: 0, more: false };

function setup(deps: Partial<CronDeps> = {}) {
  const compactIdle = vi.fn(async () => RESULT);
  const app = createApp({
    version: 'test',
    cron: () => ({ secret: SECRET, compactIdle, ...deps }),
  });
  const call = (authorization?: string) =>
    app.request('/api/cron/compact', {
      headers: authorization === undefined ? {} : { authorization },
    });
  return { compactIdle, call };
}

describe('GET /api/cron/compact', () => {
  it('runs the compaction for the caller presenting CRON_SECRET', async () => {
    const { compactIdle, call } = setup();

    const res = await call(`Bearer ${SECRET}`);

    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual(RESULT);
    expect(compactIdle).toHaveBeenCalledOnce();
  });

  it.each([
    ['no header', undefined],
    ['a wrong secret', 'Bearer not-the-secret-at-all'],
    ['the secret without the scheme', SECRET],
    ['the secret with extra bytes', `Bearer ${SECRET}x`],
  ])('refuses %s with 401 and does no work', async (_, header) => {
    const { compactIdle, call } = setup();

    const res = await call(header);

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({
      error: { code: 'unauthorized', message: 'Unauthorized.' },
    });
    expect(compactIdle).not.toHaveBeenCalled();
  });

  it.each([
    ['unset', undefined],
    ['empty', ''],
    ['too short', 'short-secret'],
  ])('refuses everyone with 503 while CRON_SECRET is %s', async (_, secret) => {
    const { compactIdle, call } = setup({ secret });

    for (const header of [undefined, 'Bearer ', `Bearer ${secret}`]) {
      const res = await call(header);
      expect(res.status).toBe(503);
    }
    expect(compactIdle).not.toHaveBeenCalled();
  });

  it('answers 503 to an authorized caller when there is no database', async () => {
    const { call } = setup({ compactIdle: null });

    const res = await call(`Bearer ${SECRET}`);

    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: { code: 'unavailable' } });
  });

  it('refuses by default: an app without cron deps never runs a job', async () => {
    const res = await createApp({ version: 'test' }).request('/api/cron/compact', {
      headers: { authorization: 'Bearer ' },
    });

    expect(res.status).toBe(503);
  });

  it.each(['HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'])(
    'answers %s with 404 and runs nothing, even with a valid bearer: only GET runs the job',
    async (method) => {
      const { compactIdle } = setup();
      const app = createApp({ version: 'test', cron: () => ({ secret: SECRET, compactIdle }) });

      const res = await app.request('/api/cron/compact', {
        method,
        headers: { authorization: `Bearer ${SECRET}` },
      });

      expect(res.status).toBe(404);
      expect(compactIdle).not.toHaveBeenCalled();
    },
  );
});

describe('bearerMatches', () => {
  it('accepts only the exact header', () => {
    expect(bearerMatches(`Bearer ${SECRET}`, SECRET)).toBe(true);
    expect(bearerMatches(`bearer ${SECRET}`, SECRET)).toBe(false);
    expect(bearerMatches(undefined, SECRET)).toBe(false);
    expect(bearerMatches('', SECRET)).toBe(false);
  });
});
