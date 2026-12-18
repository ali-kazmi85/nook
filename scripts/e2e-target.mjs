// Which deployments the realtime e2e may run against (`E2E_BASE_URL`, #67). Each run
// creates boards through the target's API and spends its Redis quota, so production
// is never a target: only a Vercel preview deployment or this machine. Two checks:
// the host, when the config loads (`e2eTarget`), and the environment the deployment
// reports on `/api/health`, before any board is created (`checkTargetEnvironment`).
// Only the second catches a production deployment's own hash URL, which looks like
// a preview's.

/** Production's host. Refused even if it ever matched a preview pattern. */
export const PRODUCTION_HOSTS = ['nook-dun-five.vercel.app'];
/** The alias of the production branch (`main`), which serves the production deployment. */
const PRODUCTION_BRANCH_ALIAS = /-git-main-/;

/**
 * Vercel preview URLs: `<project>-git-<branch>-<team>.vercel.app` (branch alias) and
 * `<project>-<9-character hash>-<team>.vercel.app` (one deployment).
 */
const PREVIEW_HOST = /^[a-z0-9-]+?-(?:git-[a-z0-9-]+|[a-z0-9]{9})-[a-z0-9-]+\.vercel\.app$/;
const LOCAL_HOSTS = ['localhost', '127.0.0.1'];

/**
 * The URL to run against, or an error saying why not.
 * @param {string} url
 * @returns {URL}
 */
export function e2eTarget(url) {
  const target = new URL(url);
  const host = target.hostname;
  if (PRODUCTION_HOSTS.includes(host) || PRODUCTION_BRANCH_ALIAS.test(host)) {
    throw new Error(`E2E_BASE_URL is production (${host}); use a preview deployment`);
  }
  if (LOCAL_HOSTS.includes(host)) return target;
  if (target.protocol === 'https:' && PREVIEW_HOST.test(host)) return target;
  throw new Error(
    `E2E_BASE_URL must be a Vercel preview (https://<project>-<hash>-<team>.vercel.app or ` +
      `https://<project>-git-<branch>-<team>.vercel.app) or localhost, not ${url}`,
  );
}

/** Production's URL: where the production smoke runs unless told otherwise. */
export const PRODUCTION_URL = `https://${PRODUCTION_HOSTS[0]}`;

/**
 * Where the production smoke (`pnpm smoke:prod`, #26) runs: `SMOKE_BASE_URL`, or
 * production when that is unset. Unlike `e2eTarget`, production is allowed: the smoke
 * specs only ever use their own `smoke-*` boards. Plain http only for this machine, to
 * try the smoke on a local stack.
 * @param {string | undefined} url
 * @returns {URL}
 */
export function smokeTarget(url) {
  const target = new URL(url || PRODUCTION_URL);
  if (target.protocol === 'https:' || LOCAL_HOSTS.includes(target.hostname)) return target;
  throw new Error(`SMOKE_BASE_URL must be https or localhost, not ${url}`);
}

const SMOKE_SUFFIX = /^[a-z0-9]{16,64}$/;

/**
 * The suffix of the smoke's board names (`smoke-ac02-<suffix>`), so nobody can guess
 * them: `SMOKE_BOARD_SUFFIX` (16–64 lowercase letters or digits, a repository secret
 * for the workflow). Required for any target but this machine, which falls back to
 * `local`. Errors never repeat the value.
 * @param {URL} target from `smokeTarget`
 * @param {string | undefined} suffix `SMOKE_BOARD_SUFFIX`
 * @returns {string}
 */
export function smokeBoardSuffix(target, suffix) {
  if (suffix) {
    if (SMOKE_SUFFIX.test(suffix)) return suffix;
    throw new Error('SMOKE_BOARD_SUFFIX must be 16–64 lowercase letters or digits');
  }
  if (LOCAL_HOSTS.includes(target.hostname)) return 'local';
  throw new Error(
    `SMOKE_BOARD_SUFFIX is required to smoke ${target.origin}: its smoke boards must not be guessable`,
  );
}

/**
 * Polls a deployment's `/api/health` until it answers OK and, if `expected` is given,
 * reports that version (the short commit sha, `appVersion`). Failed responses and
 * network errors are retried like a wrong version, until `timeoutMs` has passed; then
 * the error names the last thing seen.
 * @param {{
 *   fetchHealth: () => Promise<Response>,
 *   expected?: string | undefined,
 *   timeoutMs: number,
 *   pollMs: number,
 *   now?: () => number,
 *   sleep?: (ms: number) => Promise<void>,
 * }} options
 * @returns {Promise<string>} the version reported
 */
export async function waitForVersion({
  fetchHealth,
  expected,
  timeoutMs,
  pollMs,
  now = Date.now,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  const deadline = now() + timeoutMs;
  for (;;) {
    let seen;
    try {
      const response = await fetchHealth();
      if (response.ok) {
        const { version } = /** @type {{ version?: unknown }} */ (await response.json());
        if (typeof version !== 'string') seen = 'a health response without a version';
        else if (!expected || version === expected) return version;
        else seen = `version ${version}`;
      } else {
        seen = `HTTP ${response.status}`;
      }
    } catch (error) {
      seen = `a network error (${error instanceof Error ? error.message : String(error)})`;
    }
    if (now() >= deadline) {
      const wanted = expected ? `version ${expected}` : 'a healthy /api/health';
      throw new Error(`gave up waiting for ${wanted}; last saw ${seen}`);
    }
    await sleep(pollMs);
  }
}

/**
 * Checks the environment the target reports on `/api/health` (`environment`). This
 * machine may be anything but production; a Vercel deployment must say `preview`, so
 * a deployment too old to report it is refused as well.
 * @param {URL} target from `e2eTarget`
 * @param {unknown} environment the health response's `environment`, if any
 */
export function checkTargetEnvironment(target, environment) {
  const local = LOCAL_HOSTS.includes(target.hostname);
  if (local ? environment !== 'production' : environment === 'preview') return;
  throw new Error(
    `E2E_BASE_URL ${target.origin} reports environment ${JSON.stringify(environment)}; ` +
      `the realtime e2e runs only against a preview deployment or localhost`,
  );
}

/**
 * Deployment Protection headers for the browser (Playwright's `extraHTTPHeaders`). The
 * bypass cookie Vercel sets in reply (a 307 to the same URL, which the browser follows
 * with the cookie) also covers the requests a page makes on its own, its sockets included.
 * @param {string | undefined} secret `VERCEL_AUTOMATION_BYPASS_SECRET`
 * @returns {Record<string, string>}
 */
export function browserBypassHeaders(secret) {
  return secret
    ? { 'x-vercel-protection-bypass': secret, 'x-vercel-set-bypass-cookie': 'true' }
    : {};
}

/**
 * Deployment Protection headers for the test runner's own requests (Node's `fetch`). No
 * cookie request: Node has no cookie jar, so the 307 would repeat until fetch gives up.
 * @param {string | undefined} secret `VERCEL_AUTOMATION_BYPASS_SECRET`
 * @returns {Record<string, string>}
 */
export function requestBypassHeaders(secret) {
  return secret ? { 'x-vercel-protection-bypass': secret } : {};
}
