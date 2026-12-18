// Where a local `pnpm test:e2e` runs (#80): its two ports and its build folder, so
// several runs on one machine (each agent's, from its own worktree) never share a
// server or a build. Unset, they are the defaults CI uses.
//   E2E_WEB_PORT   the web preview (default 4173)
//   E2E_API_PORT   the API server (default 8788)
//   E2E_OUT_DIR    the build (default apps/web/dist). The build empties it first, so
//                  only a dedicated build folder is accepted: `dist` or `dist-<name>`
//                  in apps/web, or `nook-e2e-<name>` directly in /tmp or the OS temp
//                  dir. Playwright's own output goes next to it, in `<folder>-results`.
import { lstatSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readyLine } from './e2e-guard.mjs';

export const E2E_DEFAULTS = /** @type {const} */ ({
  webPort: 4173,
  apiPort: 8788,
  outDir: 'dist',
  resultsDir: 'test-results',
});

/** The web app, which a relative `E2E_OUT_DIR` is resolved against (as Vite does). */
export const WEB_DIR = fileURLToPath(new URL('../apps/web/', import.meta.url));
/** Where a `nook-e2e-<name>` build folder may live. */
const TEMP_DIRS = ['/tmp', tmpdir()];

/** Characters an out dir may use: nothing a shell or Vite would read specially. */
const SAFE_PATH = /^[A-Za-z0-9._/-]+$/;
const WEB_BUILD = /^dist(-[A-Za-z0-9][A-Za-z0-9._-]*)?$/;
const TEMP_BUILD = /^nook-e2e-[A-Za-z0-9][A-Za-z0-9._-]*$/;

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

/** @param {string} path the real path, or undefined if it doesn't exist */
function realPath(path) {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

/**
 * The absolute build folder `E2E_OUT_DIR` names, if it is a dedicated one: `dist` or
 * `dist-<name>` directly in apps/web, or `nook-e2e-<name>` directly in a temp dir,
 * compared by real path so symlinks can't lead elsewhere, and not itself a symlink.
 * @param {string} value
 * @param {{ webDir: string, tempDirs: string[] }} where
 * @returns {string}
 */
function buildFolder(value, { webDir, tempDirs }) {
  const refuse = () =>
    new Error(
      `E2E_OUT_DIR must be apps/web/dist, apps/web/dist-<name> or a nook-e2e-<name> folder ` +
        `directly in /tmp (letters, digits, '.', '_' and '-'), not ${JSON.stringify(value)}`,
    );
  // The folder goes into a shell command (`webServerCommand`): plain characters only,
  // in the value and in the folder it resolves to (the checkout's own path included).
  if (!SAFE_PATH.test(value)) throw refuse();
  const folder = resolve(webDir, value);
  if (!SAFE_PATH.test(folder)) {
    const unsafe = [...new Set(folder.replace(/[A-Za-z0-9._/-]/g, ''))].join('');
    throw new Error(
      `E2E_OUT_DIR resolves to ${JSON.stringify(folder)}, whose checkout path has characters ` +
        `the e2e command can't quote (${JSON.stringify(unsafe)}); move the checkout, or use a ` +
        `/tmp/nook-e2e-<name> folder`,
    );
  }
  const name = basename(folder);
  const parent = realPath(dirname(folder));
  const inWeb = WEB_BUILD.test(name) && parent === realPath(webDir);
  const inTemp =
    TEMP_BUILD.test(name) && tempDirs.some((dir) => parent && parent === realPath(dir));
  if (!inWeb && !inTemp) throw refuse();
  // A symlink (even a dangling one) or a file in its place is refused: the build would
  // empty whatever the link points at.
  let existing;
  try {
    existing = lstatSync(folder);
  } catch {
    existing = undefined;
  }
  if (existing && !existing.isDirectory()) throw refuse();
  return folder;
}

/**
 * The local run's ports and folders, from `E2E_WEB_PORT`, `E2E_API_PORT` and
 * `E2E_OUT_DIR`. Throws, naming the variable, on a value that can't work or that
 * isn't a dedicated build folder (the build deletes what is in it).
 * @param {Record<string, string | undefined>} env
 * @param {{ webDir?: string, tempDirs?: string[] }} [where] for tests
 * @returns {{ webPort: number, apiPort: number, outDir: string, resultsDir: string }}
 */
export function e2eLocalRun(env, { webDir = WEB_DIR, tempDirs = TEMP_DIRS } = {}) {
  const webPort = port('E2E_WEB_PORT', env.E2E_WEB_PORT, E2E_DEFAULTS.webPort);
  const apiPort = port('E2E_API_PORT', env.E2E_API_PORT, E2E_DEFAULTS.apiPort);
  if (webPort === apiPort) {
    throw new Error(`E2E_WEB_PORT and E2E_API_PORT must differ (both ${webPort})`);
  }
  if (env.E2E_OUT_DIR === undefined) {
    return { webPort, apiPort, outDir: E2E_DEFAULTS.outDir, resultsDir: E2E_DEFAULTS.resultsDir };
  }
  const outDir = buildFolder(env.E2E_OUT_DIR, { webDir, tempDirs });
  return { webPort, apiPort, outDir, resultsDir: `${outDir}-results` };
}

/**
 * The command that builds the web app into `outDir` and previews it on `webPort`.
 * `outDir` comes from `e2eLocalRun`, so it holds no quote or shell character.
 * `--bypass-lock` skips Vite's per-project command lock (Vite 8: one build and one
 * preview per checkout, whatever the port or folder), which would refuse a second run
 * from the same checkout (#131); the run's own port (`--strictPort`) and folder keep
 * runs apart instead.
 * @param {{ webPort: number, outDir: string }} run
 * @returns {string}
 */
export function webServerCommand({ webPort, outDir }) {
  if (!SAFE_PATH.test(outDir)) throw new Error(`unsafe out dir ${JSON.stringify(outDir)}`);
  return (
    `pnpm build --outDir '${outDir}' --emptyOutDir --bypass-lock && ` +
    `pnpm preview --outDir '${outDir}' --port ${webPort} --strictPort --bypass-lock`
  );
}

/**
 * @typedef {{ command: string, url: string, env: Record<string, string>, timeout?: number }} Server
 * @typedef {{ name: string, port: number }} Label
 */

/**
 * One local server's Playwright `webServer` entry (#167). In CI, or with
 * `E2E_REUSE=1` locally, Playwright starts it from `url` and `command` as usual, reusing
 * a server already on the port only with `E2E_REUSE=1`. Otherwise it is started through
 * `scripts/e2e-serve.mjs`, which refuses a port some other process already holds and
 * only reports ready once every listener on the port is its own.
 * @param {Server & Label} server
 * @param {{ ci: boolean, env: Record<string, string | undefined> }} run
 */
export function localServer({ name, port, command, url, env, timeout }, { ci, env: runEnv }) {
  const timeoutOption = timeout === undefined ? {} : { timeout };
  if (ci || runEnv.E2E_REUSE === '1') {
    return { command, url, env, reuseExistingServer: !ci, ...timeoutOption };
  }
  return {
    command: 'node ../../scripts/e2e-serve.mjs',
    env: {
      ...env,
      E2E_SERVE_NAME: name,
      E2E_SERVE_PORT: String(port),
      E2E_SERVE_URL: url,
      E2E_SERVE_COMMAND: command,
    },
    wait: { stdout: new RegExp(`^${readyLine(name)}$`, 'm') },
    ...timeoutOption,
  };
}
