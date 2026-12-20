import type { Server } from 'node:http';
import { serve } from '@hono/node-server';
import { createApp } from './app';
import { lazyBoardsFromEnv } from './boards/env';
import { createGatewayFromEnv, PRODUCTION_IP_LIMITS } from './sync/env';
import { originPolicyFromEnv } from './sync/origin';
import { attachSyncGateway } from './sync/server';
import { shutdownOnce, shutdownOnSignals } from './sync/shutdown';
import { testGatewayLimits } from './sync/test-limits';
import { appEnvironment, appVersion } from './version';

const port = Number(process.env.API_PORT ?? 3001);
/** The interface to listen on: all of them unless `API_HOST` names one (e.g. 127.0.0.1). */
const hostname = process.env.API_HOST;
/** Raised per-IP gateway limits for the e2e server (#96), checked before listening. */
const testLimits = testGatewayLimits(process.env, PRODUCTION_IP_LIMITS);
/** One origin rule for the boards API and the gateway (ADR-013, #227). */
const originPolicy = originPolicyFromEnv(process.env);

const app = createApp({
  version: appVersion(),
  environment: appEnvironment(),
  boards: lazyBoardsFromEnv(process.env, { trustProxy: false }),
  origins: { policy: originPolicy, trustProxy: false },
});

const server = serve({ fetch: app.fetch, port, ...(hostname ? { hostname } : {}) }, (info) => {
  console.log(JSON.stringify({ event: 'api_listening', port: info.port }));
});

if (testLimits) console.log(JSON.stringify({ event: 'gateway_test_limits', ...testLimits }));
const gateway = createGatewayFromEnv(process.env, {
  originPolicy,
  ...(testLimits ? { limits: testLimits } : {}),
});
attachSyncGateway(server as Server, gateway);
// Gives back this instance's socket slots at once instead of leaving them to expire.
shutdownOnSignals(shutdownOnce(server as Server, gateway), ['SIGTERM', 'SIGINT']);
