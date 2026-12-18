import { afterEach, describe, expect, it, vi } from 'vitest';

/** The config's type, from Playwright as `apps/web` resolves it. */
type PlaywrightTestConfig = (typeof import('../apps/web/playwright.config'))['default'];
type WebServer = { command: string; url: string; env?: Record<string, string> };

/** The local Playwright config (`apps/web/playwright.config.ts`) as loaded under `env`. */
async function loadConfig(env: Record<string, string>): Promise<PlaywrightTestConfig> {
  for (const name of [
    'E2E_BASE_URL',
    'NOOK_SMOKE',
    'E2E_WEB_PORT',
    'E2E_API_PORT',
    'E2E_OUT_DIR',
  ]) {
    vi.stubEnv(name, env[name]);
  }
  vi.resetModules();
  return (await import('../apps/web/playwright.config')).default;
}

function servers(config: PlaywrightTestConfig): { api: WebServer; web: WebServer } {
  const [api, web] = config.webServer as WebServer[];
  if (!api || !web) throw new Error('expected the API and web servers');
  return { api, web };
}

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
