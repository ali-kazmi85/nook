import { defineConfig, devices, type PlaywrightTestConfig } from '@playwright/test';
import { e2eLocalRun, localServer, webServerCommand } from '../../scripts/e2e-local.mjs';
import { localUrl } from './e2e/localUrl';
import {
  browserHeaders,
  deployedBaseUrl,
  remoteBaseUrl,
  sendsBypass,
  smokeBaseUrl,
} from './e2e/remote';

const isCI = Boolean(process.env.CI);

/** The acceptance suite (#26): one spec per PRD acceptance criterion, AC-01 … AC-09. */
const acceptanceSpecs = /(^|\/)acceptance\/ac-0\d-[\w-]+\.spec\.ts$/;
/** The acceptance specs that need no local server or database (not AC-06, AC-09). */
const deployableSpecs = /(^|\/)acceptance\/ac-0[1234578]-[\w-]+\.spec\.ts$/;
/** The ones the production smoke runs: creation, joining, live drawing and presence. */
const smokeSpecs = /(^|\/)acceptance\/ac-0[1245]-[\w-]+\.spec\.ts$/;

/** This run's ports and folders: `E2E_WEB_PORT`, `E2E_API_PORT`, `E2E_OUT_DIR` (#80). */
const local = e2eLocalRun(process.env);
const { apiPort, webPort } = local;

/**
 * A local build: the API and the web preview. In CI, Playwright starts them; locally,
 * `scripts/e2e-serve.mjs` does, and the run stops with an error if anything it didn't
 * start already holds (or takes) one of its ports (#167). `E2E_REUSE=1` reuses a
 * server already running there instead: a developer's own, never a factory run's.
 */
const localServers: PlaywrightTestConfig['webServer'] = [
  localServer(
    {
      name: 'API',
      port: apiPort,
      // Runs the server directly, not `pnpm start`: that script loads apps/api/.env.local
      // (hosted Neon and Upstash). Only the env below and the shell's own reach the API.
      command: 'pnpm --filter @nook/api exec tsx src/server.ts',
      url: `http://localhost:${apiPort}/api/health`,
      // Only a local Redis or database given explicitly (CI's service containers). An
      // empty REDIS_URL means the in-process pub/sub fallback.
      env: {
        API_PORT: String(apiPort),
        REDIS_URL: localUrl(process.env.REDIS_URL),
        DATABASE_URL: localUrl(process.env.DATABASE_URL),
      },
    },
    { ci: isCI, env: process.env },
  ),
  localServer(
    {
      name: 'web',
      port: webPort,
      command: webServerCommand(local),
      url: `http://localhost:${webPort}`,
      env: {
        API_URL: `http://localhost:${apiPort}`,
        VITE_STYLEGUIDE: 'true',
        VITE_TEST_HOOKS: 'true',
      },
      timeout: 120_000,
    },
    { ci: isCI, env: process.env },
  ),
];

/** The projects for a local build: everything, in Chromium, WebKit and the perf run. */
const localProjects: PlaywrightTestConfig['projects'] = [
  {
    name: 'chromium',
    use: { ...devices['Desktop Chrome'] },
    testIgnore: [/\.(perf|webkit|gateway)\.spec\.ts$/, acceptanceSpecs],
  },
  // Safari's own pinch events (gesture*), which only WebKit has.
  { name: 'webkit', use: { ...devices['Desktop Safari'] }, testMatch: /\.webkit\.spec\.ts$/ },
  // The acceptance suite: several participants a test, all sockets from this machine,
  // so one test at a time after the rest (realtime.spec.ts among them). A single pass
  // stays inside the gateway's per-IP limits (16 open sockets, 60 connections a
  // minute); `--repeat-each` in one run can exceed them (429). Run it alone with
  // `pnpm test:e2e --project acceptance --no-deps`; to repeat it, raise the local API's
  // limits for the run (`E2E_WS_SOCKETS_PER_IP`, `E2E_WS_CONNECTIONS_PER_MINUTE`, #96).
  {
    name: 'acceptance',
    use: { ...devices['Desktop Chrome'] },
    testMatch: acceptanceSpecs,
    dependencies: ['chromium', 'webkit'],
    workers: 1,
  },
  // Tests that open many sockets to the real gateway (limits, XSS, CSP; #24) also run
  // one at a time, after the acceptance suite, for the same reason.
  {
    name: 'gateway',
    use: { ...devices['Desktop Chrome'] },
    testMatch: /(?<!\.webkit)\.gateway\.spec\.ts$/,
    dependencies: ['acceptance'],
    workers: 1,
  },
  {
    name: 'gateway-webkit',
    use: { ...devices['Desktop Safari'] },
    testMatch: /\.webkit\.gateway\.spec\.ts$/,
    dependencies: ['gateway'],
    workers: 1,
  },
  // Frame-rate tests run alone, after everything else, so other tests can't steal CPU.
  // Each perf spec also holds a machine-wide lock (e2e/perfLock.ts), so only one run's
  // perf tests measure at a time (#163).
  {
    name: 'perf',
    use: { ...devices['Desktop Chrome'] },
    testMatch: /\.perf\.spec\.ts$/,
    dependencies: ['chromium', 'webkit', 'acceptance', 'gateway', 'gateway-webkit'],
    workers: 1,
  },
];

/**
 * Where a preview run keeps the Deployment Protection bypass cookie its global setup gets
 * (`e2e/remoteTarget.ts`, #166), for every browser context, and removes it at the end.
 */
const bypassStatePath = `${local.resultsDir}-bypass/state.json`;
const browserEnv = Object.fromEntries(
  Object.entries(process.env).filter(
    (entry): entry is [string, string] =>
      entry[0] !== 'VERCEL_AUTOMATION_BYPASS_SECRET' && entry[1] !== undefined,
  ),
);

/**
 * A preview deployment (`E2E_BASE_URL`, `e2e/remote.ts`): the realtime suite and the
 * acceptance specs that need no local server, since the others need test hooks a
 * deployed build doesn't have. One test at a time, for the gateway's per-IP limits.
 * The contexts carry the bypass cookie, never the secret (#166).
 */
const remoteProjects: PlaywrightTestConfig['projects'] = [
  {
    name: 'chromium',
    use: {
      ...devices['Desktop Chrome'],
      ...(sendsBypass ? { storageState: bypassStatePath } : {}),
      // Browsers start without the bypass secret in their environment.
      launchOptions: { env: browserEnv },
    },
    testMatch: [/(^|\/)realtime\.spec\.ts$/, deployableSpecs],
    workers: 1,
  },
];

/**
 * The production smoke (`pnpm smoke:prod`, `NOOK_SMOKE`): four acceptance specs, one
 * test at a time, each on its own board. A retry tells a blip from a broken deploy.
 */
const smokeProjects: PlaywrightTestConfig['projects'] = [
  {
    name: 'smoke',
    use: { ...devices['Desktop Chrome'], extraHTTPHeaders: browserHeaders },
    testMatch: smokeSpecs,
    workers: 1,
    retries: 1,
  },
];

const deployedProjects = smokeBaseUrl ? smokeProjects : remoteProjects;

export default defineConfig({
  testDir: './e2e',
  outputDir: local.resultsDir,
  fullyParallel: true,
  forbidOnly: isCI,
  retries: isCI ? 1 : 0,
  // The smoke's reports and traces hold its secret board names, so it only reports to
  // the job log, where GitHub masks the secret.
  reporter: isCI ? [['github'], smokeBaseUrl ? ['list'] : ['html', { open: 'never' }]] : 'list',
  // A deployment is farther away than localhost: allow for the round trips.
  ...(deployedBaseUrl ? { expect: { timeout: 15_000 } } : {}),
  use: {
    baseURL: deployedBaseUrl ?? `http://localhost:${webPort}`,
    // A trace records every request's headers and cookies, so a run against a preview
    // keeps none: its bypass cookie stays out of files (#166).
    trace: remoteBaseUrl ? 'off' : 'retain-on-failure',
  },
  projects: deployedBaseUrl ? deployedProjects : localProjects,
  // A preview must say it is one before any board is created there; production must
  // be up, and serving the deploy under test, before the smoke starts.
  ...(remoteBaseUrl ? { globalSetup: './e2e/remoteTarget.ts' } : {}),
  ...(smokeBaseUrl ? { globalSetup: './e2e/acceptance/smokeTarget.ts' } : {}),
  webServer: deployedBaseUrl ? [] : localServers,
});
