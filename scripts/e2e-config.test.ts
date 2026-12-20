import { readdirSync, readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';

/** The config's type, from Playwright as `apps/web` resolves it. */
type PlaywrightTestConfig = (typeof import('../apps/web/playwright.config'))['default'];
type WebServer = {
  command: string;
  url?: string;
  env?: Record<string, string>;
  reuseExistingServer?: boolean;
  timeout?: number;
  wait?: { stdout?: RegExp };
};

/**
 * Every variable the config (and `e2e/remote.ts`, which it imports) reads. Each is
 * pinned to `env`, unset unless given, so the runner's own (CI sets `CI`,
 * `DATABASE_URL` and `REDIS_URL`) can't change what a test sees.
 */
const CONFIG_ENV = [
  'E2E_BASE_URL',
  'NOOK_SMOKE',
  'SMOKE_BASE_URL',
  'SMOKE_BOARD_SUFFIX',
  'VERCEL_AUTOMATION_BYPASS_SECRET',
  'E2E_WEB_PORT',
  'E2E_API_PORT',
  'E2E_OUT_DIR',
  'CI',
  'E2E_REUSE',
  'DATABASE_URL',
  'REDIS_URL',
];

/** The local Playwright config (`apps/web/playwright.config.ts`) as loaded under `env`. */
async function loadConfig(env: Record<string, string>): Promise<PlaywrightTestConfig> {
  for (const name of CONFIG_ENV) {
    vi.stubEnv(name, env[name]);
  }
  vi.resetModules();
  return (await import('../apps/web/playwright.config')).default;
}

function entries(config: PlaywrightTestConfig): { api: WebServer; web: WebServer } {
  const [api, web] = config.webServer as WebServer[];
  if (!api || !web) throw new Error('expected the API and web servers');
  return { api, web };
}

/** The command and URL a server runs with, whether or not `e2e-serve.mjs` starts it. */
function unwrap(server: WebServer): WebServer {
  const env = server.env ?? {};
  if (server.command !== GUARD) return server;
  return { ...server, command: env.E2E_SERVE_COMMAND ?? '', url: env.E2E_SERVE_URL ?? '' };
}

function servers(config: PlaywrightTestConfig): { api: WebServer; web: WebServer } {
  const { api, web } = entries(config);
  return { api: unwrap(api), web: unwrap(web) };
}

const GUARD = 'node ../../scripts/e2e-serve.mjs';

describe('Playwright config for a local run (#80)', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('uses 4173, 8788, dist and test-results by default', async () => {
    const config = await loadConfig({});
    const { api, web } = servers(config);

    expect(api.env?.API_PORT).toBe('8788');
    expect(api.url).toBe('http://localhost:8788/api/health');
    expect(web.url).toBe('http://localhost:4173');
    expect(web.env?.API_URL).toBe('http://localhost:8788');
    expect(web.command).toContain("pnpm build --outDir 'dist' ");
    expect(web.command).toContain("pnpm preview --outDir 'dist' --port 4173 --strictPort");
    expect(config.use?.baseURL).toBe('http://localhost:4173');
    expect(config.outputDir).toBe('test-results');
  });

  it('runs every server, URL and folder on the configured ports and out dir', async () => {
    const config = await loadConfig({
      E2E_WEB_PORT: '20800',
      E2E_API_PORT: '20801',
      E2E_OUT_DIR: '/tmp/nook-e2e-builder-80',
    });
    const { api, web } = servers(config);

    expect(api.env?.API_PORT).toBe('20801');
    expect(api.url).toBe('http://localhost:20801/api/health');
    expect(web.url).toBe('http://localhost:20800');
    expect(web.env?.API_URL).toBe('http://localhost:20801');
    expect(web.command).toContain("pnpm build --outDir '/tmp/nook-e2e-builder-80' ");
    expect(web.command).toContain(
      "pnpm preview --outDir '/tmp/nook-e2e-builder-80' --port 20800 --strictPort",
    );
    expect(config.use?.baseURL).toBe('http://localhost:20800');
    expect(config.outputDir).toBe('/tmp/nook-e2e-builder-80-results');
  });

  it('fails to load on an invalid value, naming it', async () => {
    await expect(loadConfig({ E2E_API_PORT: 'nope' })).rejects.toThrow(/^E2E_API_PORT/);
  });

  it('fails to load on an out dir that is not a dedicated build folder', async () => {
    await expect(loadConfig({ E2E_OUT_DIR: '../..' })).rejects.toThrow(/^E2E_OUT_DIR/);
    await expect(loadConfig({ E2E_OUT_DIR: '/tmp/nook-e2e-$(id)' })).rejects.toThrow(
      /^E2E_OUT_DIR/,
    );
  });
});

describe("Playwright config: local servers are only ever this run's own (#167)", () => {
  afterEach(() => vi.unstubAllEnvs());
  const ports = { E2E_WEB_PORT: '21670', E2E_API_PORT: '21671' };

  it('starts each local server through e2e-serve.mjs, never reusing one', async () => {
    const { api, web } = entries(await loadConfig(ports));

    for (const [server, name, port, url] of [
      [api, 'API', '21671', 'http://localhost:21671/api/health'],
      [web, 'web', '21670', 'http://localhost:21670'],
    ] as const) {
      expect(server.command).toBe(GUARD);
      // No `url`: Playwright would reuse or refuse on its own, before the guard runs.
      expect(server.url).toBeUndefined();
      expect(server.reuseExistingServer).toBeUndefined();
      expect(server.env).toMatchObject({
        E2E_SERVE_NAME: name,
        E2E_SERVE_PORT: port,
        E2E_SERVE_URL: url,
      });
      expect(server.wait?.stdout?.test(`e2e-serve: ${name} ready\n`)).toBe(true);
      expect(server.wait?.stdout?.test(`e2e-serve: ${name} starting on port ${port}\n`)).toBe(
        false,
      );
    }
    expect(api.env?.E2E_SERVE_COMMAND).toBe('pnpm --filter @nook/api exec tsx src/server.ts');
    expect(api.env?.API_PORT).toBe('21671');
    expect(web.env?.API_URL).toBe('http://localhost:21671');
    expect(web.timeout).toBe(120_000);
  });

  it.each(['', '0', 'true', 'yes'])('still guards with E2E_REUSE=%j', async (reuse) => {
    const { api, web } = entries(await loadConfig({ ...ports, E2E_REUSE: reuse }));
    expect(api.command).toBe(GUARD);
    expect(web.command).toBe(GUARD);
  });

  it('reuses a server already on the ports only with E2E_REUSE=1', async () => {
    const { api, web } = entries(await loadConfig({ ...ports, E2E_REUSE: '1' }));
    expect(api).toMatchObject({
      command: 'pnpm --filter @nook/api exec tsx src/server.ts',
      url: 'http://localhost:21671/api/health',
      reuseExistingServer: true,
    });
    expect(web).toMatchObject({ url: 'http://localhost:21670', reuseExistingServer: true });
    expect(web.command).toContain('pnpm preview');
  });

  it.each([{}, { E2E_REUSE: '1' }])(
    'in CI (%j) keeps the servers exactly as before: no guard, no reuse',
    async (extra) => {
      const { api, web } = entries(await loadConfig({ ...ports, ...extra, CI: 'true' }));
      expect(api).toEqual({
        command: 'pnpm --filter @nook/api exec tsx src/server.ts',
        url: 'http://localhost:21671/api/health',
        env: { API_PORT: '21671', REDIS_URL: '', DATABASE_URL: '' },
        reuseExistingServer: false,
      });
      expect(web).toEqual({
        command:
          "pnpm build --outDir 'dist' --emptyOutDir --bypass-lock && " +
          "pnpm preview --outDir 'dist' --port 21670 --strictPort --bypass-lock",
        url: 'http://localhost:21670',
        env: {
          API_URL: 'http://localhost:21671',
          VITE_STYLEGUIDE: 'true',
          VITE_TEST_HOOKS: 'true',
        },
        reuseExistingServer: false,
        timeout: 120_000,
      });
    },
  );

  it('in CI passes its local database and Redis URLs to the API, as before', async () => {
    const { api } = entries(
      await loadConfig({
        ...ports,
        CI: 'true',
        DATABASE_URL: 'postgres://nook:nook@localhost:5432/nook',
        REDIS_URL: 'redis://localhost:6379',
      }),
    );
    expect(api.env).toEqual({
      API_PORT: '21671',
      REDIS_URL: 'redis://localhost:6379',
      DATABASE_URL: 'postgres://nook:nook@localhost:5432/nook',
    });
  });

  it('has no local servers for a deployed target', async () => {
    const config = await loadConfig({ E2E_BASE_URL: 'http://localhost:21679' });
    expect(config.webServer).toEqual([]);
  });
});

describe('Playwright config: a preview run writes no secret to files (#166)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const preview = 'https://nook-git-t-1-a-ali-kazmi-s-projects.vercel.app';

  it('keeps no trace and sends the secret from no browser context', async () => {
    const config = await loadConfig({
      E2E_BASE_URL: preview,
      VERCEL_AUTOMATION_BYPASS_SECRET: 's3cret',
      E2E_OUT_DIR: '/tmp/nook-e2e-builder-1',
    });
    expect(config.use?.trace).toBe('off');
    expect(config.projects).toHaveLength(1);
    const [project] = config.projects ?? [];
    expect(project?.use?.extraHTTPHeaders).toBeUndefined();
    expect(project?.use?.storageState).toBe('/tmp/nook-e2e-builder-1-results-bypass/state.json');
    expect(project?.use?.launchOptions?.env).toBeDefined();
    expect(project?.use?.launchOptions?.env).not.toHaveProperty('VERCEL_AUTOMATION_BYPASS_SECRET');
    expect(JSON.stringify(config)).not.toContain('s3cret');
  });

  it('has no cookie file without a secret', async () => {
    const config = await loadConfig({ E2E_BASE_URL: preview });
    expect(config.use?.trace).toBe('off');
    expect(config.projects?.[0]?.use?.storageState).toBeUndefined();
  });

  it('still keeps a trace of a failed local test', async () => {
    expect((await loadConfig({})).use?.trace).toBe('retain-on-failure');
  });
});

describe('Playwright config: one perf spec at a time on this machine (#163)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('runs perf alone, after every other project', async () => {
    for (const env of [{}, { CI: 'true' }]) {
      const perf = (await loadConfig(env)).projects?.find((p) => p.name === 'perf');
      expect(perf).toMatchObject({
        dependencies: ['chromium', 'webkit', 'acceptance', 'gateway', 'gateway-webkit'],
        workers: 1,
      });
    }
  });

  it('has every perf spec hold the perf lock, whatever projects a run selects', () => {
    const e2e = new URL('../apps/web/e2e/', import.meta.url);
    const specs = readdirSync(e2e).filter((f) => f.endsWith('.perf.spec.ts'));
    expect(specs.length).toBeGreaterThan(0);
    for (const spec of specs) {
      expect(readFileSync(new URL(spec, e2e), 'utf8'), spec).toMatch(/^usePerfLock\(\);$/m);
    }
  });
});
