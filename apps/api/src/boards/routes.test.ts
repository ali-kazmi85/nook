import {
  apiErrorSchema,
  boardSchema,
  BOARD_NAME_MAX_LENGTH,
  createBoardResponseSchema,
} from '@nook/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app';
import { nodeClientIp } from '../http/client-ip';
import { createMemoryRateLimiter, type RateLimiter } from '../rate-limit';
import { MemoryDirectory } from '../test/memory-directory';
import type { BoardsDeps } from './routes';

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

function setup(overrides: Partial<BoardsDeps> = {}) {
  const time = clock();
  const directory = new MemoryDirectory();
  const deps: BoardsDeps = {
    directory,
    requestLimiter: createMemoryRateLimiter({ limit: 120, windowMs: 60_000 }, time.now),
    creationLimiter: createMemoryRateLimiter({ limit: 20, windowMs: 60_000 }, time.now),
    clientIp: (c) => c.req.header('x-test-ip') ?? '203.0.113.1',
    ...overrides,
  };
  const app = createApp({ version: 'test', boards: () => deps });
  const post = (body: unknown, headers: Record<string, string> = {}) =>
    app.request('/api/boards', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  const get = (slug: string, headers: Record<string, string> = {}) =>
    app.request(`/api/boards/${encodeURIComponent(slug)}`, { headers });
  return { app, directory, time, post, get };
}

async function expectError(res: Response, status: number, code: string) {
  expect(res.status).toBe(status);
  expect(apiErrorSchema.parse(await res.json()).error.code).toBe(code);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('POST /api/boards', () => {
  it('creates a board for a new name (WB-01)', async () => {
    const { post } = setup();

    const res = await post({ name: '  Design   Sync ' });

    expect(res.status).toBe(201);
    expect(createBoardResponseSchema.parse(await res.json())).toEqual({
      slug: 'design-sync',
      displayName: 'Design Sync',
      created: true,
    });
  });

  it('resolves the same name in other case or spacing to the same board (WB-02, AC-08)', async () => {
    const { post } = setup();
    await post({ name: 'Design Sync' });

    for (const name of ['design sync', 'DESIGN SYNC', '   Design    Sync  ', 'design-sync']) {
      const res = await post({ name });
      expect(res.status).toBe(200);
      expect(createBoardResponseSchema.parse(await res.json())).toEqual({
        slug: 'design-sync',
        displayName: 'Design Sync',
        created: false,
      });
    }
  });

  it.each([
    ['empty', ''],
    ['only spaces', '   '],
    ['no letters or numbers', '!!! ---'],
    ['too long', 'a'.repeat(BOARD_NAME_MAX_LENGTH + 1)],
  ])('rejects an invalid name (%s) with 400', async (_, name) => {
    const { post, directory } = setup();

    await expectError(await post({ name }), 400, 'invalid_board_name');
    expect(directory.boards.size).toBe(0);
  });

  it.each([
    ['malformed JSON', '{"name":'],
    ['a missing name', {}],
    ['a non-string name', { name: 7 }],
    ['unknown keys', { name: 'x', id: 'y' }],
    ['an array', ['x']],
  ])('rejects %s with 400', async (_, body) => {
    const { post } = setup();

    await expectError(await post(body), 400, 'invalid_request');
  });

  it('rejects a body that is not application/json with 415', async () => {
    const { post } = setup();

    await expectError(
      await post('name=x', { 'content-type': 'application/x-www-form-urlencoded' }),
      415,
      'unsupported_media_type',
    );
    await expectError(
      await post({ name: 'x' }, { 'content-type': 'text/plain' }),
      415,
      'unsupported_media_type',
    );
  });

  it('rejects a body over 4 KB with 413, with or without a content-length', async () => {
    const { app, post, directory } = setup();
    const body = JSON.stringify({ name: 'x', pad: ' '.repeat(4096) });

    await expectError(await post(body), 413, 'payload_too_large');
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(body));
        controller.close();
      },
    });
    const chunked = await app.request('/api/boards', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: stream,
      duplex: 'half',
    } as RequestInit);
    await expectError(chunked, 413, 'payload_too_large');
    expect(directory.boards.size).toBe(0);
  });

  it('refuses the 21st creation in a minute from one IP with 429 and Retry-After', async () => {
    const { post, time } = setup();

    for (let i = 1; i <= 20; i++) {
      expect((await post({ name: `board ${i}` })).status).toBe(201);
    }
    const refused = await post({ name: 'board 21' });

    await expectError(refused, 429, 'rate_limited');
    expect(refused.headers.get('retry-after')).toBe('60');
    expect((await post({ name: 'board 21' }, { 'x-test-ip': '203.0.113.2' })).status).toBe(201);
    time.advance(60_001);
    expect((await post({ name: 'board 22' })).status).toBe(201);
  });

  it('does not spend the creation limit on names that already exist', async () => {
    const { post } = setup();
    await post({ name: 'standup' });

    for (let i = 0; i < 30; i++) expect((await post({ name: 'Standup' })).status).toBe(200);
    expect((await post({ name: 'retro' })).status).toBe(201);
  });

  it.each(['requestLimiter', 'creationLimiter'] as const)(
    'fails closed: when the %s throws, the request fails and nothing is created',
    async (limiter) => {
      const broken: RateLimiter = {
        hit: () => Promise.reject(new Error('redis down')),
        close: async () => undefined,
      };
      vi.spyOn(console, 'log').mockImplementation(() => undefined);
      const { post, directory } = setup({ [limiter]: broken });

      await expectError(await post({ name: 'new board' }), 500, 'internal');
      expect(directory.boards.size).toBe(0);
    },
  );

  it('logs the board id on creation and never the name', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const { post, directory } = setup();

    await post({ name: 'Secret Plans' });

    const lines = log.mock.calls.map(([line]) => String(line));
    const board = directory.boards.get('secret-plans');
    expect(lines).toContainEqual(JSON.stringify({ event: 'board_create', board_id: board?.id }));
    expect(lines.join('\n')).not.toMatch(/secret/i);
  });
});

describe('GET /api/boards/:slug', () => {
  it('returns the metadata of an existing board', async () => {
    const { post, get } = setup();
    await post({ name: 'Design Sync' });

    const res = await get('design-sync');

    expect(res.status).toBe(200);
    expect(boardSchema.parse(await res.json())).toEqual({
      slug: 'design-sync',
      displayName: 'Design Sync',
    });
  });

  it('normalizes the slug before looking it up', async () => {
    const { post, get } = setup();
    await post({ name: 'हिन्दी टीम' });

    const res = await get('हिन्दी टीम');

    expect(boardSchema.parse(await res.json()).slug).toBe('हिन्दी-टीम');
  });

  it('returns 404 for an unknown board, without creating it', async () => {
    const { get, directory } = setup();

    await expectError(await get('nobody-here'), 404, 'not_found');
    expect(directory.boards.size).toBe(0);
  });

  it('returns 400 for a slug that is not a valid board name', async () => {
    const { get } = setup();

    await expectError(await get('---'), 400, 'invalid_board_name');
    await expectError(await get('a'.repeat(1000)), 400, 'invalid_board_name');
  });
});

describe('boards API limits and headers', () => {
  it('refuses the 121st boards request in a minute from one IP with 429 (ADR-007)', async () => {
    const { get } = setup();

    for (let i = 0; i < 120; i++) expect((await get('missing')).status).toBe(404);
    const refused = await get('missing');

    await expectError(refused, 429, 'rate_limited');
    expect(refused.headers.get('retry-after')).toBe('60');
    expect((await get('missing', { 'x-test-ip': '198.51.100.7' })).status).toBe(404);
  });

  it('never includes the internal UUID in any response', async () => {
    const { post, get, directory } = setup();
    const bodies = [
      await (await post({ name: 'Ops' })).text(),
      await (await post({ name: 'ops' })).text(),
      await (await get('ops')).text(),
    ];
    const id = directory.boards.get('ops')?.id ?? '';

    expect(id).toMatch(UUID);
    for (const body of bodies) {
      expect(body).not.toContain(id);
      expect(body).not.toMatch(UUID);
    }
    expect(Object.keys(JSON.parse(bodies[0] ?? '{}')).sort()).toEqual([
      'created',
      'displayName',
      'slug',
    ]);
  });

  it('answers 503 when there is no database', async () => {
    const app = createApp({ version: 'test' });

    await expectError(await app.request('/api/boards/x'), 503, 'unavailable');
  });

  it.each(['/api/health', '/api/boards/missing', '/api/nope'])(
    'sets security headers on %s',
    async (path) => {
      const { app } = setup();

      const res = await app.request(path);

      expect(res.headers.get('content-security-policy')).toBe(
        "default-src 'none'; frame-ancestors 'none'",
      );
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res.headers.get('referrer-policy')).toBe('no-referrer');
      expect(res.headers.get('x-frame-options')).toBe('DENY');
    },
  );

  it('marks boards responses as not cacheable', async () => {
    const { get } = setup();

    expect((await get('missing')).headers.get('cache-control')).toBe('no-store');
  });
});

describe('boards API limits for IPv6 clients (#56)', () => {
  /** The real client-address lookup behind a trusted proxy, as on Vercel. */
  const from = (ip: string) => ({ 'x-forwarded-for': `${ip}, 10.0.0.1` });

  it('counts every address in one /64 against one REST limit, and other /64s apart', async () => {
    const { get } = setup({ clientIp: nodeClientIp(true) });

    for (let i = 0; i < 60; i++)
      expect((await get('missing', from('2001:db8::1'))).status).toBe(404);
    for (let i = 0; i < 60; i++) {
      expect((await get('missing', from('2001:0DB8:0:0:ffff::2'))).status).toBe(404);
    }

    await expectError(await get('missing', from('2001:db8::abcd:1')), 429, 'rate_limited');
    expect((await get('missing', from('2001:db8:0:1::1'))).status).toBe(404);
  });

  it('counts every address in one /64 against one creation limit, and other /64s apart', async () => {
    const { post } = setup({ clientIp: nodeClientIp(true) });

    for (let i = 1; i <= 20; i++) {
      const ip = i % 2 === 0 ? '2001:db8::1' : '2001:db8::ffff:ffff:ffff:2';
      expect((await post({ name: `board ${i}` }, from(ip))).status).toBe(201);
    }

    await expectError(await post({ name: 'board 21' }, from('2001:db8::3')), 429, 'rate_limited');
    expect((await post({ name: 'board 21' }, from('2001:db8:0:1::3'))).status).toBe(201);
  });
});
