import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { apiErrorSchema } from '@nook/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app';
import { createMemoryRateLimiter, type RateLimiter } from '../rate-limit';
import { originPolicyFromEnv, SAME_ORIGIN_ONLY } from '../sync/origin';
import { MemoryDirectory } from '../test/memory-directory';
import type { BoardsDeps, OriginCheck } from './routes';

/**
 * The boards API refuses requests other sites' pages start (#227), with the gateway's
 * Origin rule (ADR-013): the origins it must keep admitting and the hostile shapes.
 */

const PRODUCTION = 'nook-dun-five.vercel.app';
const DEPLOYMENT = 'nook-abc123-team.vercel.app';
const BRANCH = 'nook-git-t-227-team.vercel.app';
const CUSTOM = 'https://nook.example';
/** The Vercel function's policy (`vercel.ts`): system variables plus the allow-list. */
const vercel: OriginCheck = {
  policy: originPolicyFromEnv(
    {
      VERCEL: '1',
      VERCEL_PROJECT_PRODUCTION_URL: PRODUCTION,
      VERCEL_URL: DEPLOYMENT,
      VERCEL_BRANCH_URL: BRANCH,
      SYNC_ALLOWED_ORIGINS: CUSTOM,
    },
    () => undefined,
  ),
  trustProxy: true,
};
/** The local server's policy (`server.ts`) off Vercel: loopback pages are allowed. */
const local: OriginCheck = { policy: originPolicyFromEnv({}, () => undefined), trustProxy: false };

/** A limiter that counts its hits, so a test can tell a refusal spent nothing. */
function countingLimiter(): RateLimiter & { hits: number } {
  const inner = createMemoryRateLimiter({ limit: 1000, windowMs: 60_000 });
  const limiter = {
    hits: 0,
    hit: (key: string) => {
      limiter.hits += 1;
      return inner.hit(key);
    },
    close: () => inner.close(),
  };
  return limiter;
}

function setup(origins: OriginCheck, withDeps = true) {
  const directory = new MemoryDirectory();
  const requestLimiter = countingLimiter();
  const creationLimiter = countingLimiter();
  const deps: BoardsDeps = {
    directory,
    requestLimiter,
    creationLimiter,
    clientIp: () => '203.0.113.1',
  };
  const app = createApp({ version: 'test', boards: () => (withDeps ? deps : null), origins });
  const send = (method: string, path: string, headers: Record<string, string>) =>
    app.request(path, {
      method,
      headers: { 'content-type': 'application/json', ...headers },
      ...(method === 'POST' ? { body: JSON.stringify({ name: 'Plan' }) } : {}),
    });
  return { app, directory, requestLimiter, creationLimiter, send };
}

/** Behind Vercel's proxy: an internal `Host`, the public one in `X-Forwarded-Host`. */
const proxied = (publicHost: string | undefined, origin?: string) => ({
  host: 'internal.vercel',
  'x-forwarded-proto': 'https',
  ...(publicHost ? { 'x-forwarded-host': publicHost } : {}),
  ...(origin === undefined ? {} : { origin }),
});

function expectNoCors(res: Response) {
  for (const name of res.headers.keys()) expect(name).not.toMatch(/^access-control-/);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('origins the boards API admits (#227)', () => {
  it.each<[string, OriginCheck, Record<string, string>]>([
    ['production, by X-Forwarded-Host', vercel, proxied(PRODUCTION, `https://${PRODUCTION}`)],
    [
      'any preview, by X-Forwarded-Host',
      vercel,
      proxied('nook-x1-team.vercel.app', 'https://nook-x1-team.vercel.app'),
    ],
    [
      'production, by VERCEL_PROJECT_PRODUCTION_URL',
      vercel,
      proxied(undefined, `https://${PRODUCTION}`),
    ],
    ['the deployment, by VERCEL_URL', vercel, proxied(undefined, `https://${DEPLOYMENT}`)],
    ['the branch preview, by VERCEL_BRANCH_URL', vercel, proxied(undefined, `https://${BRANCH}`)],
    ['an origin in SYNC_ALLOWED_ORIGINS', vercel, proxied(undefined, CUSTOM)],
    [
      'production by Host itself',
      vercel,
      { host: PRODUCTION, 'x-forwarded-proto': 'https', origin: `https://${PRODUCTION}` },
    ],
    [
      'local dev (Vite on 5173, proxied)',
      local,
      { host: 'localhost:3001', origin: 'http://localhost:5173' },
    ],
    [
      'the e2e preview (proxied)',
      local,
      { host: 'localhost:20001', origin: 'http://localhost:20000' },
    ],
    [
      'a 127.0.0.1 page locally',
      local,
      { host: 'localhost:3001', origin: 'http://127.0.0.1:4173' },
    ],
    ['a non-browser client (no Origin)', vercel, proxied(PRODUCTION)],
    [
      'a same-origin GET (no Origin, Sec-Fetch-Site: same-origin)',
      vercel,
      { ...proxied(PRODUCTION), 'sec-fetch-site': 'same-origin' },
    ],
    [
      'an address typed by the user (Sec-Fetch-Site: none)',
      vercel,
      { ...proxied(PRODUCTION), 'sec-fetch-site': 'none' },
    ],
  ])('%s', async (_name, origins, headers) => {
    const { send, directory } = setup(origins);

    const created = await send('POST', '/api/boards', headers);
    expect(created.status).toBe(201);
    expect(directory.boards.has('plan')).toBe(true);
    expect((await send('GET', '/api/boards/plan', headers)).status).toBe(200);
    expect((await send('HEAD', '/api/boards/plan', headers)).status).toBe(200);
    const preflight = await send('OPTIONS', '/api/boards', headers);
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('allow')).toBe('GET, HEAD, POST, OPTIONS');
    for (const res of [created, preflight]) expectNoCors(res);
  });
});

describe('requests the boards API refuses (#227)', () => {
  const hostile: [string, Record<string, string>, string][] = [
    ['another site', proxied(PRODUCTION, 'https://evil.example'), 'not_allowed'],
    ['Origin: null', proxied(PRODUCTION, 'null'), 'null'],
    ['a suffix lookalike', proxied(PRODUCTION, `https://${PRODUCTION}.evil.com`), 'not_allowed'],
    ['a prefix lookalike', proxied(PRODUCTION, `https://evil${PRODUCTION}`), 'not_allowed'],
    ['another Vercel app', proxied(PRODUCTION, 'https://evil.vercel.app'), 'not_allowed'],
    ['http instead of https', proxied(PRODUCTION, `http://${PRODUCTION}`), 'not_allowed'],
    ['a trailing slash', proxied(PRODUCTION, `https://${PRODUCTION}/`), 'malformed'],
    ['an uppercase host', proxied(PRODUCTION, 'https://Nook-Dun-Five.vercel.app'), 'malformed'],
    ['an explicit default port', proxied(PRODUCTION, `https://${PRODUCTION}:443`), 'malformed'],
    ['another port', proxied(PRODUCTION, `https://${PRODUCTION}:8443`), 'not_allowed'],
    ['http on port 443', proxied(PRODUCTION, `http://${PRODUCTION}:443`), 'not_allowed'],
    ['a path', proxied(PRODUCTION, `https://${PRODUCTION}/b/x`), 'malformed'],
    ['two values', proxied(PRODUCTION, `https://${PRODUCTION}, https://evil.example`), 'malformed'],
    ['empty', proxied(PRODUCTION, ''), 'malformed'],
    ['an extension', proxied(PRODUCTION, 'chrome-extension://abcdef'), 'not_allowed'],
    ['a loopback page on Vercel', proxied(PRODUCTION, 'http://localhost:5173'), 'not_allowed'],
    [
      'a subdomain of an allowed origin',
      proxied(undefined, 'https://a.nook.example'),
      'not_allowed',
    ],
    [
      "another site's link or image (no Origin, cross-site)",
      { ...proxied(PRODUCTION), 'sec-fetch-site': 'cross-site' },
      'cross_site',
    ],
    [
      'a sibling subdomain (no Origin, same-site)',
      { ...proxied(PRODUCTION), 'sec-fetch-site': 'same-site' },
      'cross_site',
    ],
    [
      'an unknown Sec-Fetch-Site',
      { ...proxied(PRODUCTION), 'sec-fetch-site': 'other' },
      'cross_site',
    ],
  ];

  describe.each(['POST', 'GET', 'HEAD', 'OPTIONS'])('%s', (method) => {
    const path = method === 'POST' || method === 'OPTIONS' ? '/api/boards' : '/api/boards/plan';

    it.each(hostile)('%s: 403, before any limit or lookup', async (_name, headers, reason) => {
      const { send, directory, requestLimiter, creationLimiter } = setup(vercel);
      await directory.createIfAbsent('plan', 'Plan');
      const find = vi.spyOn(directory, 'find');
      const create = vi.spyOn(directory, 'createIfAbsent');
      const logs = vi.spyOn(console, 'log').mockImplementation(() => undefined);

      const res = await send(method, path, headers);

      expect(res.status).toBe(403);
      if (method !== 'HEAD') {
        expect(apiErrorSchema.parse(await res.json()).error.code).toBe('forbidden');
      }
      expectNoCors(res);
      expect(requestLimiter.hits).toBe(0);
      expect(creationLimiter.hits).toBe(0);
      expect(find).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
      const events = logs.mock.calls.map(([line]) => JSON.parse(String(line)) as { event: string });
      expect(events).toEqual([expect.objectContaining({ event: 'rest_origin_refused', reason })]);
      // Never the raw header: only the reason, the scheme class and a parsed hostname.
      for (const event of events) {
        for (const key of Object.keys(event)) {
          expect(['event', 'reason', 'scheme', 'host']).toContain(key);
        }
        if (headers.origin && headers.origin !== 'null')
          expect(JSON.stringify(event)).not.toContain(`"${headers.origin}"`);
      }
    });
  });

  it('without X-Forwarded-Proto, only the allow-list admits behind the proxy', async () => {
    const { send } = setup(vercel);
    const unproxied = (host: string) => {
      const headers: Record<string, string> = { ...proxied(host, `https://${host}`) };
      delete headers['x-forwarded-proto'];
      return headers;
    };
    expect((await send('GET', '/api/boards/plan', unproxied(PRODUCTION))).status).toBe(404);
    expect(
      (await send('GET', '/api/boards/plan', unproxied('nook-x1-team.vercel.app'))).status,
    ).toBe(403);
  });

  it('refuses before answering 503 when there is no database', async () => {
    const { send } = setup(vercel, false);
    expect(
      (await send('GET', '/api/boards/plan', proxied(PRODUCTION, 'https://evil.example'))).status,
    ).toBe(403);
    expect((await send('GET', '/api/boards/plan', proxied(PRODUCTION))).status).toBe(503);
  });

  it('admits only the host on a default policy (no allow-list, no loopback)', async () => {
    const { send } = setup({ policy: SAME_ORIGIN_ONLY, trustProxy: false });
    const host = { host: 'api.example' };
    expect(
      (await send('GET', '/api/boards/plan', { ...host, origin: 'http://api.example' })).status,
    ).toBe(404);
    // The local server speaks plain http, so an https page can't be its own origin.
    expect(
      (await send('GET', '/api/boards/plan', { ...host, origin: 'https://api.example' })).status,
    ).toBe(403);
    expect(
      (await send('GET', '/api/boards/plan', { ...host, origin: 'http://localhost:5173' })).status,
    ).toBe(403);
    // X-Forwarded-Host only counts behind a trusted proxy.
    expect(
      (
        await send('GET', '/api/boards/plan', {
          ...proxied('evil.example'),
          origin: 'https://evil.example',
        })
      ).status,
    ).toBe(403);
  });
});

describe('through a real Node server', () => {
  let server: Server | undefined;

  afterEach(async () => {
    const running = server;
    server = undefined;
    if (!running) return;
    running.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      running.close((error) => (error ? reject(error) : resolve())),
    );
  });

  it('compares Origin with the Host the request arrived with', async () => {
    const { app } = setup({ policy: SAME_ORIGIN_ONLY, trustProxy: false });
    const port = await new Promise<number>((resolve) => {
      server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, (info) =>
        resolve(info.port),
      ) as Server;
    });
    expect((server?.address() as AddressInfo).port).toBe(port);
    const get = (origin: string) =>
      fetch(`http://127.0.0.1:${port}/api/boards/plan`, { headers: { origin } });

    expect((await get(`http://127.0.0.1:${port}`)).status).toBe(404);
    expect((await get(`http://127.0.0.1:${port + 1}`)).status).toBe(403);
    expect((await get(`https://127.0.0.1:${port}`)).status).toBe(403);
  });
});
