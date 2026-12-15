import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchHealth } from './health';

function stubFetch(response: Response) {
  const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(response);
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('fetchHealth', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns the parsed health response', async () => {
    const fetchMock = stubFetch(Response.json({ ok: true, version: 'abc1234' }));

    await expect(fetchHealth()).resolves.toEqual({ ok: true, version: 'abc1234' });
    expect(fetchMock).toHaveBeenCalledWith('/api/health', {});
  });

  it('throws on a non-2xx status', async () => {
    stubFetch(new Response('down', { status: 503 }));

    await expect(fetchHealth()).rejects.toThrow('HTTP 503');
  });

  it('throws on a malformed body', async () => {
    stubFetch(Response.json({ ok: 'yes' }));

    await expect(fetchHealth()).rejects.toThrow();
  });
});
