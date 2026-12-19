import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * The JS bundle budget (#27) on the real production build: `pnpm check` builds the web
 * app (in memory) with its own Vite config, whose plugin fails the build over budget.
 */
describe('the web build', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('checks every route against its JS budget, and is within them', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    // Vitest runs with NODE_ENV=test, which Vite keeps: React would be its dev build.
    vi.stubEnv('NODE_ENV', 'production');

    await build({
      root: fileURLToPath(new URL('..', import.meta.url)),
      configFile: fileURLToPath(new URL('../vite.config.ts', import.meta.url)),
      logLevel: 'silent',
      build: { write: false },
    });

    const reported = log.mock.calls.flat().join('\n');
    // The budgets in scripts/bundle-budget.mjs.
    for (const name of ['landing page', 'board page']) {
      expect(reported).toMatch(new RegExp(`^bundle budget: ${name} [\\d.]+ KB of `, 'm'));
    }
  }, 120_000);
});
