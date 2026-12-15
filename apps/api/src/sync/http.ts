import { createServer, type Server } from 'node:http';
import { waitUntil } from '@vercel/functions';
import { createGatewayFromEnv } from './env';
import { attachSyncGateway } from './server';

/**
 * The WebSocket gateway function (ADR-003). Vercel Functions accept an exported
 * `http.Server` and forward the upgrade to it. Plain HTTP requests get 426.
 */
export function createSyncServer(env: NodeJS.ProcessEnv): Server {
  const server = createServer((_req, res) => {
    res.writeHead(426, { connection: 'close', upgrade: 'websocket' }).end('Upgrade Required');
  });
  // Vercel sets x-forwarded-for to the real client address, so it's safe to trust here.
  const gateway = createGatewayFromEnv(env, { trustProxy: true, waitUntil });
  attachSyncGateway(server, gateway);
  server.on('close', () => void gateway?.close());
  return server;
}
