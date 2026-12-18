// Where a local `pnpm test:e2e` runs (#80): its two ports and its build folder, so
// several runs on one machine (each agent's, from its own worktree) never share a
// server or a build. Unset, they are the defaults CI uses.
//   E2E_WEB_PORT   the web preview (default 4173)
//   E2E_API_PORT   the API server (default 8788)
//   E2E_OUT_DIR    the build, relative to apps/web or absolute (default dist);
//                  Playwright's own output goes next to it, in `<E2E_OUT_DIR>-results`

export const E2E_DEFAULTS = /** @type {const} */ ({
  webPort: 4173,
  apiPort: 8788,
  outDir: 'dist',
  resultsDir: 'test-results',
});

/**
 * @param {string} name
 * @param {string | undefined} value
 * @param {number} fallback
 * @returns {number}
 */
function port(name, value, fallback) {
  if (value === undefined) return fallback;
  const parsed = /^\d+$/.test(value) ? Number(value) : NaN;
  if (parsed >= 1024 && parsed <= 65535) return parsed;
  throw new Error(`${name} must be a port from 1024 to 65535, not ${JSON.stringify(value)}`);
}

/**
 * The local run's ports and folders, from `E2E_WEB_PORT`, `E2E_API_PORT` and
 * `E2E_OUT_DIR`. Throws, naming the variable, on a value that can't work.
 * @param {Record<string, string | undefined>} env
 * @returns {{ webPort: number, apiPort: number, outDir: string, resultsDir: string }}
 */
export function e2eLocalRun(env) {
  const webPort = port('E2E_WEB_PORT', env.E2E_WEB_PORT, E2E_DEFAULTS.webPort);
  const apiPort = port('E2E_API_PORT', env.E2E_API_PORT, E2E_DEFAULTS.apiPort);
  if (webPort === apiPort) {
    throw new Error(`E2E_WEB_PORT and E2E_API_PORT must differ (both ${webPort})`);
  }
  const outDir = env.E2E_OUT_DIR;
  if (outDir === undefined) {
    return { webPort, apiPort, outDir: E2E_DEFAULTS.outDir, resultsDir: E2E_DEFAULTS.resultsDir };
  }
  if (!outDir.trim()) throw new Error('E2E_OUT_DIR must name a folder, not be empty');
  return { webPort, apiPort, outDir, resultsDir: `${outDir}-results` };
}

/**
 * The command that builds the web app into `outDir` and previews it on `webPort`.
 * `--bypass-lock` skips Vite's per-project command lock (Vite 8: one build and one
 * preview per checkout, whatever the port or folder), which would refuse a second run
 * from the same checkout (#131); the run's own port (`--strictPort`) and folder keep
 * runs apart instead.
 * @param {{ webPort: number, outDir: string }} run
 * @returns {string}
 */
export function webServerCommand({ webPort, outDir }) {
  const dir = JSON.stringify(outDir);
  return (
    `pnpm build --outDir ${dir} --emptyOutDir --bypass-lock && ` +
    `pnpm preview --outDir ${dir} --port ${webPort} --strictPort --bypass-lock`
  );
}
