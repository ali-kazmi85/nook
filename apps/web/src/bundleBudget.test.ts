import { fileURLToPath } from 'node:url';
import { build, type Rolldown } from 'vite';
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
    // A production build, as Vercel makes it: no dev-only style guide (#34).
    vi.stubEnv('VITE_STYLEGUIDE', '');

    const output = await build({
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

    // The dev-only style guide (#34) ships no chunk, and its route isn't in the router.
    const [result] = [output].flat() as Rolldown.RolldownOutput[];
    const chunks = (result?.output ?? []).flatMap((file) => (file.type === 'chunk' ? [file] : []));
    expect(chunks.length).toBeGreaterThan(0);
    for (const chunk of chunks) {
      expect(chunk.moduleIds.filter((id) => /\/src\/styleguide\/\w+\.tsx$/.test(id))).toEqual([]);
      expect(chunk.code).not.toContain('_styleguide');
      expect(chunk.code).not.toContain('Warm paper, soft ink');
    }
  }, 120_000);
});
