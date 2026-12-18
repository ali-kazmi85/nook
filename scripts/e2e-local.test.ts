import { describe, expect, it } from 'vitest';
import { E2E_DEFAULTS, e2eLocalRun, webServerCommand } from './e2e-local.mjs';

describe('local e2e run (E2E_WEB_PORT, E2E_API_PORT, E2E_OUT_DIR)', () => {
  it('keeps the CI defaults when nothing is set', () => {
    expect(e2eLocalRun({})).toEqual({
      webPort: 4173,
      apiPort: 8788,
      outDir: 'dist',
      resultsDir: 'test-results',
    });
  });

  it('takes its ports and build folder from the env, with results next to the build', () => {
    expect(
      e2eLocalRun({
        E2E_WEB_PORT: '20800',
        E2E_API_PORT: '20801',
        E2E_OUT_DIR: '/tmp/nook-e2e-builder-80',
      }),
    ).toEqual({
      webPort: 20800,
      apiPort: 20801,
      outDir: '/tmp/nook-e2e-builder-80',
      resultsDir: '/tmp/nook-e2e-builder-80-results',
    });
  });

  it('sets each variable on its own', () => {
    expect(e2eLocalRun({ E2E_WEB_PORT: '5000' })).toMatchObject({ webPort: 5000, apiPort: 8788 });
    expect(e2eLocalRun({ E2E_API_PORT: '5001' })).toMatchObject({ webPort: 4173, apiPort: 5001 });
    expect(e2eLocalRun({ E2E_OUT_DIR: 'dist-qa' })).toMatchObject({
      webPort: 4173,
      outDir: 'dist-qa',
      resultsDir: 'dist-qa-results',
    });
  });

  it.each(['', 'abc', '4173a', '80', '1023', '65536', '-1', '4173.5', ' 4173'])(
    'refuses the port %j, naming the variable',
    (value) => {
      expect(() => e2eLocalRun({ E2E_WEB_PORT: value })).toThrow(/^E2E_WEB_PORT must be a port/);
      expect(() => e2eLocalRun({ E2E_API_PORT: value })).toThrow(/^E2E_API_PORT must be a port/);
    },
  );

  it('accepts the ends of the port range', () => {
    expect(e2eLocalRun({ E2E_WEB_PORT: '1024', E2E_API_PORT: '65535' })).toMatchObject({
      webPort: 1024,
      apiPort: 65535,
    });
  });

  it('refuses the same port for the web and the API', () => {
    expect(() => e2eLocalRun({ E2E_WEB_PORT: '8788' })).toThrow(
      'E2E_WEB_PORT and E2E_API_PORT must differ (both 8788)',
    );
  });

  it.each(['', '   '])('refuses an empty out dir %j', (value) => {
    expect(() => e2eLocalRun({ E2E_OUT_DIR: value })).toThrow(/^E2E_OUT_DIR must name a folder/);
  });
});

describe('the e2e web server command', () => {
  it('builds into the out dir and previews it on the web port, strictly', () => {
    expect(webServerCommand({ webPort: 20800, outDir: '/tmp/nook-e2e-qa-80' })).toBe(
      'pnpm build --outDir "/tmp/nook-e2e-qa-80" --emptyOutDir --bypass-lock && ' +
        'pnpm preview --outDir "/tmp/nook-e2e-qa-80" --port 20800 --strictPort --bypass-lock',
    );
  });

  it('is the previous build and preview on the defaults, plus the lock bypass', () => {
    expect(webServerCommand(E2E_DEFAULTS)).toBe(
      'pnpm build --outDir "dist" --emptyOutDir --bypass-lock && ' +
        'pnpm preview --outDir "dist" --port 4173 --strictPort --bypass-lock',
    );
  });
});
