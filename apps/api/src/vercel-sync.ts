import { createServer } from 'node:http';
import { createBusFromEnv } from './sync/bus';
import { createSyncGateway } from './sync/gateway';
import { attachSyncGateway } from './sync/server';

/**
 * The WebSocket gateway function (ADR-003). Vercel Functions accept an exported
 * `http.Server` and forward the upgrade to it. Plain HTTP requests get 426.
 */
const server = createServer((_req, res) => {
  res.writeHead(426, { connection: 'close', upgrade: 'websocket' }).end('Upgrade Required');
});

attachSyncGateway(server, createSyncGateway({ bus: createBusFromEnv() }));

export default server;
