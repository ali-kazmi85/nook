import { defineConfig, devices } from '@playwright/test';

const isCI = Boolean(process.env.CI);

/** Only a local database (CI's service container, local Docker); never one from .env.local. */
function localDatabaseUrl(): string {
  const url = process.env.DATABASE_URL;
  if (!url) return '';
  return ['localhost', '127.0.0.1'].includes(new URL(url).hostname) ? url : '';
}
const apiPort = 8788;
const webPort = 4173;

export default defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  forbidOnly: isCI,
  retries: isCI ? 1 : 0,
  reporter: isCI ? [['github'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: `http://localhost:${webPort}`,
    trace: 'retain-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
      testIgnore: /\.(perf|webkit)\.spec\.ts$/,
    },
    // Safari's own pinch events (gesture*), which only WebKit has.
    { name: 'webkit', use: { ...devices['Desktop Safari'] }, testMatch: /\.webkit\.spec\.ts$/ },
    // Frame-rate tests run alone, after everything else, so other tests can't steal CPU.
    {
      name: 'perf',
      use: { ...devices['Desktop Chrome'] },
      testMatch: /\.perf\.spec\.ts$/,
      dependencies: ['chromium'],
      workers: 1,
    },
  ],
  webServer: [
    {
      command: 'pnpm --filter @nook/api start',
      url: `http://localhost:${apiPort}/api/health`,
      // Only a Redis or database given explicitly (CI's service containers); never one
      // from .env.local. An empty value stops `--env-file-if-exists` from filling it in.
      env: {
        API_PORT: String(apiPort),
        REDIS_URL: process.env.REDIS_URL ?? '',
        DATABASE_URL: localDatabaseUrl(),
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
  ],
});
