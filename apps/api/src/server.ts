import type { Server } from 'node:http';
import { serve } from '@hono/node-server';
import { createApp } from './app';
import { lazyBoardsFromEnv } from './boards/env';
import { createGatewayFromEnv } from './sync/env';
import { attachSyncGateway } from './sync/server';
import { shutdownOnce, shutdownOnSignals } from './sync/shutdown';
import { appEnvironment, appVersion } from './version';

const port = Number(process.env.API_PORT ?? 3001);

const app = createApp({
  version: appVersion(),
  environment: appEnvironment(),
  boards: lazyBoardsFromEnv(process.env, { trustProxy: false }),
});

const server = serve({ fetch: app.fetch, port }, (info) => {
  console.log(JSON.stringify({ event: 'api_listening', port: info.port }));
});

const gateway = createGatewayFromEnv(process.env);
attachSyncGateway(server as Server, gateway);
// Gives back this instance's socket slots at once instead of leaving them to expire.
shutdownOnSignals(shutdownOnce(server as Server, gateway), ['SIGTERM', 'SIGINT']);
