import { afterEach, describe, expect, it, vi } from 'vitest';
import { lookupBoard, resolveBoard } from './boards';

function stubFetch(impl: () => Promise<Response>) {
  const fetchMock = vi.fn<typeof fetch>().mockImplementation(impl);
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const errorBody = (code: string, message: string) => ({ error: { code, message } });

describe('resolveBoard', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('posts the raw name and returns the board', async () => {
    const board = { slug: 'design-sync', displayName: 'Design sync', created: true };
    const fetchMock = stubFetch(async () => Response.json(board, { status: 201 }));

    await expect(resolveBoard('Design sync')).resolves.toEqual({ ok: true, board });
    expect(fetchMock).toHaveBeenCalledWith('/api/boards', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Design sync' }),
    });
  });

  it('returns the server message for an invalid name', async () => {
    stubFetch(async () =>
      Response.json(errorBody('invalid_board_name', 'Use a letter or number.'), { status: 400 }),
    );

    await expect(resolveBoard('!!!')).resolves.toEqual({
      ok: false,
      kind: 'invalid-name',
      message: 'Use a letter or number.',
    });
  });

  it('reports rate limiting with the Retry-After seconds', async () => {
    stubFetch(
      async () =>
        new Response(JSON.stringify(errorBody('rate_limited', 'Slow down')), {
          status: 429,
          headers: { 'Retry-After': '60' },
        }),
    );

    await expect(resolveBoard('a')).resolves.toEqual({
      ok: false,
      kind: 'rate-limited',
      retryAfterSeconds: 60,
    });
  });

  it('reports rate limiting without a usable Retry-After', async () => {
    stubFetch(async () => new Response('', { status: 429, headers: { 'Retry-After': 'soon' } }));

    await expect(resolveBoard('a')).resolves.toEqual({
      ok: false,
      kind: 'rate-limited',
      retryAfterSeconds: null,
    });
  });

  it.each([
    ['a 503', async () => Response.json(errorBody('unavailable', 'Down'), { status: 503 })],
    ['a network failure', async () => Promise.reject(new TypeError('Failed to fetch'))],
  ])('reports %s as unavailable', async (_label, impl) => {
    stubFetch(impl);

    await expect(resolveBoard('a')).resolves.toEqual({ ok: false, kind: 'unavailable' });
  });

  it.each([
    ['a 500', async () => Response.json(errorBody('internal', 'Oops'), { status: 500 })],
    [
      'a 413',
      async () => Response.json(errorBody('payload_too_large', 'Too big'), { status: 413 }),
    ],
    [
      'a 415',
      async () => Response.json(errorBody('unsupported_media_type', 'JSON'), { status: 415 }),
    ],
    [
      'a 400 invalid_request',
      async () =>
        Response.json(errorBody('invalid_request', 'Expected a body like { "name": "…" }'), {
          status: 400,
        }),
    ],
    ['a 400 without the error shape', async () => new Response('bad', { status: 400 })],
    ['a malformed success body', async () => Response.json({ slug: '' })],
  ])('reports %s as a server error', async (_label, impl) => {
    stubFetch(impl);

    await expect(resolveBoard('a')).resolves.toEqual({ ok: false, kind: 'server-error' });
  });

  it('rethrows when aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    stubFetch(async () => Promise.reject(new DOMException('Aborted', 'AbortError')));

    await expect(resolveBoard('a', controller.signal)).rejects.toThrow('Aborted');
  });
});

describe('lookupBoard', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('gets the board by its encoded slug', async () => {
    const board = { slug: 'हिन्दी-टीम', displayName: 'हिन्दी टीम' };
    const fetchMock = stubFetch(async () => Response.json(board));

    await expect(lookupBoard('हिन्दी-टीम')).resolves.toEqual({ ok: true, board });
    expect(fetchMock).toHaveBeenCalledWith(`/api/boards/${encodeURIComponent('हिन्दी-टीम')}`, {});
  });

  it('reports a missing board as not found', async () => {
    stubFetch(async () =>
      Response.json(errorBody('not_found', 'Board not found.'), { status: 404 }),
    );

    await expect(lookupBoard('nope')).resolves.toEqual({ ok: false, kind: 'not-found' });
  });

  it.each([
    [
      'a 429',
      async () => new Response('', { status: 429, headers: { 'Retry-After': '30' } }),
      { ok: false, kind: 'rate-limited', retryAfterSeconds: 30 },
    ],
    [
      'a 503',
      async () => Response.json(errorBody('unavailable', 'Down'), { status: 503 }),
      { ok: false, kind: 'unavailable' },
    ],
    [
      'a network failure',
      async () => Promise.reject(new TypeError('Failed to fetch')),
      { ok: false, kind: 'unavailable' },
    ],
    [
      'a 500',
      async () => Response.json(errorBody('internal', 'Oops'), { status: 500 }),
      { ok: false, kind: 'server-error' },
    ],
    [
      'a malformed success body',
      async () => Response.json({ slug: 'a', displayName: 'A', id: 7 }),
      { ok: false, kind: 'server-error' },
    ],
  ])('reports %s', async (_label, impl, result) => {
    stubFetch(impl);

    await expect(lookupBoard('a')).resolves.toEqual(result);
  });

  it('rethrows when aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    stubFetch(async () => Promise.reject(new DOMException('Aborted', 'AbortError')));

    await expect(lookupBoard('a', controller.signal)).rejects.toThrow('Aborted');
  });
});
