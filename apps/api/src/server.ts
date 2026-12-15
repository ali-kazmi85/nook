import type { Server } from 'node:http';
import { serve } from '@hono/node-server';
import { createApp } from './app';
import { createBusFromEnv } from './sync/bus';
import { createSyncGateway } from './sync/gateway';
import { attachSyncGateway } from './sync/server';
import { appVersion } from './version';

const port = Number(process.env.API_PORT ?? 3001);

const server = serve({ fetch: createApp({ version: appVersion() }).fetch, port }, (info) => {
  console.log(JSON.stringify({ event: 'api_listening', port: info.port }));
});

attachSyncGateway(server as Server, createSyncGateway({ bus: createBusFromEnv() }));
