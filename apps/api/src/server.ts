import { serve } from '@hono/node-server';
import { createApp } from './app';
import { appVersion } from './version';

const port = Number(process.env.API_PORT ?? 3001);

serve({ fetch: createApp({ version: appVersion() }).fetch, port }, (info) => {
  console.log(JSON.stringify({ event: 'api_listening', port: info.port }));
});
