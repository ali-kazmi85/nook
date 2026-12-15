import { defineConfig, devices } from '@playwright/test';

const isCI = Boolean(process.env.CI);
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
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: [
    {
      command: 'pnpm --filter @nook/api start',
      url: `http://localhost:${apiPort}/api/health`,
      // Only a Redis given explicitly (CI's service container); never one from .env.local.
      env: { API_PORT: String(apiPort), REDIS_URL: process.env.REDIS_URL ?? '' },
      reuseExistingServer: !isCI,
    },
    {
      command: `pnpm build && pnpm preview --port ${webPort} --strictPort`,
      url: `http://localhost:${webPort}`,
      env: { API_URL: `http://localhost:${apiPort}`, VITE_STYLEGUIDE: 'true' },
      reuseExistingServer: !isCI,
      timeout: 120_000,
    },
  ],
});
