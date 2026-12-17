import { defineConfig, devices, type PlaywrightTestConfig } from '@playwright/test';
import { browserHeaders, remoteBaseUrl } from './e2e/remote';

const isCI = Boolean(process.env.CI);

/**
 * A URL from the shell only if it points at this machine (CI's service containers,
 * local Docker); otherwise empty. Never a hosted Neon or Upstash URL.
 */
function localUrl(url: string | undefined): string {
  if (!url) return '';
  return ['localhost', '127.0.0.1'].includes(new URL(url).hostname) ? url : '';
}
const apiPort = 8788;
const webPort = 4173;

/** A local build: the API and the web preview, started here unless already running. */
const localServers: PlaywrightTestConfig['webServer'] = [
  {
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
    reuseExistingServer: !isCI,
  },
  {
    command: `pnpm build && pnpm preview --port ${webPort} --strictPort`,
    url: `http://localhost:${webPort}`,
    env: {
      API_URL: `http://localhost:${apiPort}`,
      VITE_STYLEGUIDE: 'true',
      VITE_TEST_HOOKS: 'true',
    },
    reuseExistingServer: !isCI,
    timeout: 120_000,
  },
];

/** The projects for a local build: everything, in Chromium, WebKit and the perf run. */
const localProjects: PlaywrightTestConfig['projects'] = [
  {
    name: 'chromium',
    use: { ...devices['Desktop Chrome'] },
    testIgnore: /\.(perf|webkit|gateway)\.spec\.ts$/,
  },
  // Safari's own pinch events (gesture*), which only WebKit has.
  { name: 'webkit', use: { ...devices['Desktop Safari'] }, testMatch: /\.webkit\.spec\.ts$/ },
  // Tests that open many sockets to the real gateway (limits, XSS, CSP; #24) run one at
  // a time after the rest, so they stay inside its per-IP limits (16 open sockets, 60
  // connections a minute) alongside realtime.spec.ts.
  {
    name: 'gateway',
    use: { ...devices['Desktop Chrome'] },
    testMatch: /(?<!\.webkit)\.gateway\.spec\.ts$/,
    dependencies: ['chromium', 'webkit'],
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
  {
    name: 'perf',
    use: { ...devices['Desktop Chrome'] },
    testMatch: /\.perf\.spec\.ts$/,
    dependencies: ['chromium', 'webkit', 'gateway', 'gateway-webkit'],
    workers: 1,
  },
];

/**
 * A deployed build (`E2E_BASE_URL`, `e2e/remote.ts`): the realtime suite only, since
 * the others need test hooks a deployed build doesn't have.
 */
const remoteProjects: PlaywrightTestConfig['projects'] = [
  {
    name: 'chromium',
    use: { ...devices['Desktop Chrome'], extraHTTPHeaders: browserHeaders },
    testMatch: /(^|\/)realtime\.spec\.ts$/,
  },
];

export default defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  forbidOnly: isCI,
  retries: isCI ? 1 : 0,
  reporter: isCI ? [['github'], ['html', { open: 'never' }]] : 'list',
  // A deployment is farther away than localhost: allow for the round trips.
  ...(remoteBaseUrl ? { expect: { timeout: 15_000 } } : {}),
  use: {
    baseURL: remoteBaseUrl ?? `http://localhost:${webPort}`,
    trace: 'retain-on-failure',
  },
  projects: remoteBaseUrl ? remoteProjects : localProjects,
  // A deployed build must say it is a preview before any board is created there.
  ...(remoteBaseUrl ? { globalSetup: './e2e/remoteTarget.ts' } : {}),
  webServer: remoteBaseUrl ? [] : localServers,
});
