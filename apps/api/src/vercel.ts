import { getRequestListener } from '@hono/node-server';
import { createApp } from './app';
import { appVersion } from './version';

/** Node-style handler for the Vercel function built by `scripts/vercel-output.mjs`. */
export default getRequestListener(createApp({ version: appVersion() }).fetch);
