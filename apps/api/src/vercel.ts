import { getRequestListener } from '@hono/node-server';
import { createApp } from './app';
import { lazyBoardsFromEnv } from './boards/env';
import { lazyCronFromEnv } from './cron/env';
import { nodeClientIp } from './http/client-ip';
import { METRICS_BEACONS_PER_IP } from './metrics/routes';
import { createMemoryRateLimiter } from './rate-limit';
import { appEnvironment, appVersion } from './version';

/** Node-style handler for the Vercel function built by `scripts/vercel-output.mjs`. */
export default getRequestListener(
  createApp({
    version: appVersion(),
    environment: appEnvironment(),
    // Vercel sets x-forwarded-for to the real client address, so it's safe to trust here.
    boards: lazyBoardsFromEnv(process.env, { trustProxy: true }),
    cron: lazyCronFromEnv(process.env),
    metrics: {
      limiter: createMemoryRateLimiter(METRICS_BEACONS_PER_IP),
      clientIp: nodeClientIp(true),
    },
  }).fetch,
);
