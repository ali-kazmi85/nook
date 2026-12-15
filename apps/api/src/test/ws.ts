import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import WebSocket from 'ws';
import type { SyncGateway } from '../sync/gateway';
import { attachSyncGateway } from '../sync/server';

export interface TestServer {
  url: string;
  close(): Promise<void>;
}

/** Serves a gateway on an ephemeral port, like one Vercel function instance. */
export async function serveGateway(gateway: SyncGateway): Promise<TestServer> {
  const server: Server = createServer((_req, res) => res.writeHead(426).end());
  attachSyncGateway(server, gateway);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `ws://127.0.0.1:${port}`,
    async close() {
      await gateway.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export interface TestClient {
  ws: WebSocket;
  /** Every frame received, in order. */
  received: Uint8Array[];
  instance: string | undefined;
  /** Resolves once `count` frames have arrived in total. */
  waitFor(count: number): Promise<Uint8Array[]>;
  closed: Promise<{ code: number; reason: string }>;
}

/** A raw WebSocket client that records frames, for asserting what the server sends. */
export async function connect(
  url: string,
  headers: Record<string, string> = {},
): Promise<TestClient> {
  const ws = new WebSocket(url, { headers });
  const received: Uint8Array[] = [];
  const waiters: (() => void)[] = [];
  let instance: string | undefined;

  ws.on('upgrade', (res) => {
    const header = res.headers['x-nook-instance'];
    instance = Array.isArray(header) ? header[0] : header;
  });
  ws.on('message', (data: Buffer) => {
    received.push(new Uint8Array(data));
    for (const wake of waiters.splice(0)) wake();
  });
  const closed = new Promise<{ code: number; reason: string }>((resolve) =>
    ws.on('close', (code, reason) => resolve({ code, reason: reason.toString() })),
  );

  await new Promise<void>((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('unexpected-response', (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
    ws.once('error', reject);
  });

  return {
    ws,
    received,
    get instance() {
      return instance;
    },
    async waitFor(count) {
      while (received.length < count) {
        await new Promise<void>((resolve) => waiters.push(resolve));
      }
      return received;
    },
    closed,
  };
}

/** Resolves after `ms`, so a test can assert that nothing more arrived. */
export const settle = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms));
