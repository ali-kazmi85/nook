import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import handler from './vercel';

describe('Vercel function handler', () => {
  let server: Server | undefined;

  afterEach(async () => {
    vi.unstubAllEnvs();
    const running = server;
    server = undefined;
    if (!running) return;
    running.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      running.close((error) => (error ? reject(error) : resolve())),
    );
  });

  it('serves /api/health as a Node request listener', async () => {
    server = createServer(handler);
    await new Promise<void>((resolve) => server?.listen(0, resolve));
    const { port } = server.address() as AddressInfo;

    const res = await fetch(`http://localhost:${port}/api/health`);

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true });
  });

  it("checks the boards API's Origin with the gateway's env policy (#227)", async () => {
    vi.stubEnv('SYNC_ALLOWED_ORIGINS', 'https://nook.example');
    vi.stubEnv('DATABASE_URL', '');
    vi.resetModules();
    const { default: fresh } = await import('./vercel');
    server = createServer(fresh);
    await new Promise<void>((resolve) => server?.listen(0, resolve));
    const { port } = server.address() as AddressInfo;
    const get = (origin: string) =>
      fetch(`http://localhost:${port}/api/boards/plan`, { headers: { origin } });

    // Admitted, then 503: there's no database.
    expect((await get('https://nook.example')).status).toBe(503);
    expect((await get('https://evil.example')).status).toBe(403);
  });
});
