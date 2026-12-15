import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { getRequestListener } from '@hono/node-server';
import { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';
import { nodeClientIp } from './client-ip';

let server: Server | undefined;

afterEach(async () => {
  const running = server;
  server = undefined;
  running?.closeAllConnections();
  await new Promise<void>((resolve) => (running ? running.close(() => resolve()) : resolve()));
});

async function ipSeen(trustProxy: boolean, headers: Record<string, string> = {}) {
  const app = new Hono().get('/', (c) => c.text(nodeClientIp(trustProxy)(c)));
  server = createServer(getRequestListener(app.fetch));
  await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return (await fetch(`http://127.0.0.1:${port}/`, { headers })).text();
}

describe('nodeClientIp', () => {
  it('uses the first x-forwarded-for entry behind a trusted proxy', async () => {
    expect(await ipSeen(true, { 'x-forwarded-for': '203.0.113.9, 10.0.0.1' })).toBe('203.0.113.9');
  });

  it('falls back to the socket address when the header is missing', async () => {
    expect(await ipSeen(true)).toBe('127.0.0.1');
  });

  it('ignores x-forwarded-for unless the proxy is trusted', async () => {
    expect(await ipSeen(false, { 'x-forwarded-for': '203.0.113.9' })).toBe('127.0.0.1');
  });
});
