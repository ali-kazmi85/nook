import type { Server } from 'node:http';
import { serve } from '@hono/node-server';
import { createApp } from './app';
import { lazyBoardsFromEnv } from './boards/env';
import { createGatewayFromEnv } from './sync/env';
import { attachSyncGateway } from './sync/server';
import { appVersion } from './version';

const port = Number(process.env.API_PORT ?? 3001);

const app = createApp({
  version: appVersion(),
  boards: lazyBoardsFromEnv(process.env, { trustProxy: false }),
});

const server = serve({ fetch: app.fetch, port }, (info) => {
  console.log(JSON.stringify({ event: 'api_listening', port: info.port }));
});

attachSyncGateway(server as Server, createGatewayFromEnv(process.env));
