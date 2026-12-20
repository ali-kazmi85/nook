import { afterEach, describe, expect, it } from 'vitest';
import { MemoryStore } from '../test/memory-store';
import { sharedSlots } from '../test/socket-slots';
import { connect, serveGateway, type TestServer } from '../test/ws';
import { createMemoryRateLimiter } from '../rate-limit';
import { createMemoryBus } from './bus';
import { createSyncGateway, type GatewayOptions } from './gateway';
import { originPolicyFromEnv } from './origin';

/** The gateway checks `Origin` before anything else on an upgrade (ADR-013, #149). */
describe('gateway origin check', () => {
  let servers: TestServer[] = [];

  afterEach(async () => {
    await Promise.all(servers.map((server) => server.close()));
    servers = [];
  });

  async function instance(options: Partial<GatewayOptions> = {}) {
    const store = new MemoryStore();
    store.addBoard('room');
    const events: Record<string, unknown>[] = [];
    const gateway = createSyncGateway({
      bus: createMemoryBus(),
      store,
      log: (event) => events.push(event),
      ...options,
    });
    const server = await serveGateway(gateway);
    servers.push(server);
    const url = `${server.url}/api/sync/room`;
    const host = new URL(server.url).host;
    return { url, host, store, events };
  }

  it('admits an Origin naming the host the request was sent to', async () => {
    const { url, host } = await instance();
    const client = await connect(url, { origin: `http://${host}` });
    expect(client.instance).toBeDefined();
  });

  it('admits an upgrade with no Origin (a non-browser client)', async () => {
    const { url } = await instance();
    await expect(connect(url)).resolves.toBeDefined();
  });

  it.each([
    ['another site', 'https://evil.example'],
    ['the same host on another port', 'http://127.0.0.1:1'],
    ['null', 'null'],
    ['a malformed value', 'not a url'],
    ['a non-canonical form', 'http://127.0.0.1:1/'],
    ['an extension', 'chrome-extension://abcdef'],
  ])('refuses %s with 403 and logs ws_origin_refused', async (_name, origin) => {
    const { url, events } = await instance();
    await expect(connect(url, { origin })).rejects.toThrow('HTTP 403');
    const refused = events.filter((event) => event.event === 'ws_origin_refused');
    expect(refused).toHaveLength(1);
    // The raw header never reaches the log ('null' is also the reason's name).
    if (origin !== 'null') expect(JSON.stringify(refused[0])).not.toContain(origin);
    expect(events.some((event) => event.event === 'ws_connect')).toBe(false);
  });

  it('logs the reason and the parsed host, never the raw header', async () => {
    const { url, events } = await instance();
    await expect(connect(url, { origin: 'https://evil.example:8443' })).rejects.toThrow('403');
    await expect(connect(url, { origin: 'null' })).rejects.toThrow('403');
    await expect(connect(url, { origin: 'HTTPS://Evil.example' })).rejects.toThrow('403');
    expect(events.filter((event) => event.event === 'ws_origin_refused')).toEqual([
      {
        event: 'ws_origin_refused',
        instance: expect.any(String),
        reason: 'not_allowed',
        scheme: 'https',
        host: 'evil.example',
      },
      { event: 'ws_origin_refused', instance: expect.any(String), reason: 'null' },
      { event: 'ws_origin_refused', instance: expect.any(String), reason: 'malformed' },
    ]);
  });

  it('refuses before the socket cap, the rate limit and the board lookup', async () => {
    const shared = sharedSlots(1);
    const { url, host, store } = await instance({
      connectionLimiter: createMemoryRateLimiter({ limit: 1, windowMs: 60_000 }),
      maxSocketsPerIp: 1,
      socketSlots: shared,
    });
    let lookups = 0;
    const findBoard = store.findBoard.bind(store);
    store.findBoard = (slug) => {
      lookups += 1;
      return findBoard(slug);
    };
    for (let i = 0; i < 5; i += 1) {
      await expect(connect(url, { origin: 'https://evil.example' })).rejects.toThrow('403');
    }
    expect(lookups).toBe(0);
    expect(shared.claims).toBe(0);
    // The one connection the limits allow is still there for the real page.
    await expect(connect(url, { origin: `http://${host}` })).resolves.toBeDefined();
    expect(lookups).toBe(1);
  });

  it('matches X-Forwarded-Host only behind a trusted proxy', async () => {
    const origin = 'https://nook.example';
    const forwarded = { origin, 'x-forwarded-host': 'nook.example', 'x-forwarded-proto': 'https' };
    const proxied = await instance({ trustProxy: true });
    await expect(connect(proxied.url, forwarded)).resolves.toBeDefined();
    const direct = await instance();
    await expect(connect(direct.url, forwarded)).rejects.toThrow('403');
  });

  it('matches the scheme the trusted proxy reports (#227)', async () => {
    const proxied = await instance({ trustProxy: true });
    const headers = (origin: string, proto?: string) => ({
      origin,
      'x-forwarded-host': 'nook.example',
      ...(proto ? { 'x-forwarded-proto': proto } : {}),
    });
    await expect(connect(proxied.url, headers('http://nook.example', 'https'))).rejects.toThrow(
      '403',
    );
    await expect(connect(proxied.url, headers('https://nook.example'))).rejects.toThrow('403');
    await expect(
      connect(proxied.url, headers('http://nook.example', 'http')),
    ).resolves.toBeDefined();
  });

  it('admits origins the environment allows, and loopback only off Vercel', async () => {
    const quiet = () => undefined;
    const local = await instance({ originPolicy: originPolicyFromEnv({}, quiet) });
    await expect(connect(local.url, { origin: 'http://localhost:5173' })).resolves.toBeDefined();
    const vercel = await instance({
      originPolicy: originPolicyFromEnv(
        { VERCEL: '1', VERCEL_BRANCH_URL: 'nook-git-x-team.vercel.app' },
        quiet,
      ),
    });
    await expect(
      connect(vercel.url, { origin: 'https://nook-git-x-team.vercel.app' }),
    ).resolves.toBeDefined();
    await expect(connect(vercel.url, { origin: 'http://localhost:5173' })).rejects.toThrow('403');
  });
});
