import { createServer, type Server } from 'node:http';
import { waitUntil } from '@vercel/functions';
import { createGatewayFromEnv } from './env';
import { attachSyncGateway } from './server';
import { shutdownOnce, shutdownOnSignals } from './shutdown';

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
  const shutdown = shutdownOnce(server, gateway);
  // Upgraded sockets keep `close` from firing, so the gateway also closes on SIGTERM,
  // giving back its socket slots at once instead of leaving them to expire (#53).
  const removeSignalHandlers = shutdownOnSignals(shutdown, ['SIGTERM']);
  server.on('close', () => {
    removeSignalHandlers();
    void shutdown();
  });
  return server;
}
