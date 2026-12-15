import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import handler from './vercel';

describe('Vercel function handler', () => {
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

  it('serves /api/health as a Node request listener', async () => {
    server = createServer(handler);
    await new Promise<void>((resolve) => server?.listen(0, resolve));
    const { port } = server.address() as AddressInfo;

    const res = await fetch(`http://localhost:${port}/api/health`);

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true });
  });
});
