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

/** The project and team in every Vercel preview host of this repo. */
const PREVIEW_PROJECT = 'nook';
const PREVIEW_TEAM = 'ali-kazmi-s-projects';
/** The longest DNS label Vercel serves a branch alias under unchanged. */
const MAX_HOST_LABEL = 63;
/** A factory branch name (CLAUDE.md): `t/<issue#>-<slug>`, lowercase words joined by single hyphens. */
const FACTORY_BRANCH = /^t\/[0-9]+(?:-[a-z0-9]+)+$/;

/**
 * The URL of a factory branch's Vercel preview (#166): its branch alias,
 * `<project>-git-<branch, "/" as "->-<team>.vercel.app`, which serves the branch's
 * latest deployment. Vercel shortens a longer label with a hash nobody can predict, so
 * such a branch, like any name that isn't a factory branch, is refused rather than
 * guessed at. A wrong guess could only miss: the preview e2e's own checks still stop a
 * run on a host that isn't a preview serving the expected version.
 * @param {string} branch
 * @returns {URL}
 */
export function previewBranchUrl(branch) {
  if (!FACTORY_BRANCH.test(branch)) {
    throw new Error('the branch must be a factory branch name, t/<issue#>-<slug>');
  }
  const label = `${PREVIEW_PROJECT}-git-${branch.replace('/', '-')}-${PREVIEW_TEAM}`;
  if (label.length > MAX_HOST_LABEL) {
    const max = MAX_HOST_LABEL - (label.length - branch.length);
    throw new Error(
      `the branch name is ${branch.length} characters; Vercel shortens the alias of one ` +
        `over ${max} with a hash, so its preview URL can't be predicted`,
    );
  }
  return e2eTarget(`https://${label}.vercel.app`);
}

/** A commit sha as git prints it: 7 to 40 lowercase hex characters. */
const COMMIT_SHA = /^[0-9a-f]{7,40}$/;

/**
 * The version a deployment of a commit reports on `/api/health` (`appVersion`: the
 * sha's first 7 characters), from `E2E_EXPECT_VERSION`; undefined when that is unset
 * or empty. Anything but a commit sha is refused.
 * @param {string | undefined} sha
 * @returns {string | undefined}
 */
export function expectedVersion(sha) {
  if (!sha) return undefined;
  if (COMMIT_SHA.test(sha)) return sha.slice(0, 7);
  throw new Error('E2E_EXPECT_VERSION must be a commit sha: 7 to 40 lowercase hex characters');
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

/** The acceptance criteria the production smoke runs, each on its own board. */
export const SMOKE_CRITERIA = /** @type {const} */ (['ac01', 'ac02', 'ac04', 'ac05']);

/**
 * A smoke spec's board: `smoke-<criterion>-<suffix>`.
 * @param {(typeof SMOKE_CRITERIA)[number]} criterion
 * @param {string} suffix from `smokeBoardSuffix`
 * @returns {string}
 */
export function smokeSlug(criterion, suffix) {
  return `smoke-${criterion}-${suffix}`;
}

/** The shortest suffix accepted: long enough not to be guessed. */
export const SMOKE_SUFFIX_MIN = 16;
/** A command that prints a valid suffix, for error messages and docs. */
export const SMOKE_SUFFIX_COMMAND = 'openssl rand -hex 16';

/**
 * The longest suffix that still leaves every smoke board name within the board name
 * limit (`BOARD_NAME_MAX_LENGTH` in `@nook/shared`, passed in: scripts can't import it).
 * @param {number} maxNameLength
 * @returns {number}
 */
export function smokeSuffixMax(maxNameLength) {
  return maxNameLength - Math.max(...SMOKE_CRITERIA.map((c) => smokeSlug(c, '').length));
}

/**
 * The suffix of the smoke's board names (`smoke-ac02-<suffix>`), so nobody can guess
 * them: `SMOKE_BOARD_SUFFIX` (lowercase letters or digits, from 16 up to what keeps
 * every board name valid; a repository secret for the workflow). Required for any
 * target but this machine, which falls back to `local`. Errors never repeat the value.
 * @param {URL} target from `smokeTarget`
 * @param {string | undefined} suffix `SMOKE_BOARD_SUFFIX`
 * @param {number} maxNameLength `BOARD_NAME_MAX_LENGTH`
 * @returns {string}
 */
export function smokeBoardSuffix(target, suffix, maxNameLength) {
  if (suffix) {
    const max = smokeSuffixMax(maxNameLength);
    const valid = /^[a-z0-9]+$/.test(suffix) && suffix.length >= SMOKE_SUFFIX_MIN;
    if (valid && suffix.length <= max) return suffix;
    throw new Error(
      `SMOKE_BOARD_SUFFIX must be ${SMOKE_SUFFIX_MIN}–${max} lowercase letters or digits ` +
        `(e.g. from \`${SMOKE_SUFFIX_COMMAND}\`)`,
    );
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

/** The cookie Vercel sets once a request has passed Deployment Protection with the secret. */
export const BYPASS_COOKIE = '_vercel_jwt';

/**
 * The bypass cookie from the reply to a request sent with the secret and
 * `x-vercel-set-bypass-cookie` (#166), as a Playwright `storageState` cookie, so the
 * browser contexts carry the cookie and never the secret: Playwright prints a failed
 * request's headers in its errors and error-context files. A deployment without
 * protection answers 2xx with no cookie: then there is nothing to carry (null). Anything
 * else, including a reply that sets the cookie twice or empty, stops the run.
 * @param {URL} target from `e2eTarget`
 * @param {number} status the reply's status
 * @param {string[]} setCookies the reply's `Set-Cookie` headers (`Headers.getSetCookie()`)
 * @returns {{ name: string, value: string, domain: string, path: string, expires: number,
 *   httpOnly: boolean, secure: boolean, sameSite: 'Lax' } | null}
 */
export function bypassCookie(target, status, setCookies) {
  const values = setCookies
    .map((header) => header.split(';', 1)[0]?.trim() ?? '')
    .filter((pair) => pair.startsWith(`${BYPASS_COOKIE}=`))
    .map((pair) => pair.slice(BYPASS_COOKIE.length + 1));
  const reachable = status >= 200 && status < 400;
  if (reachable && values.length === 1 && values[0]) {
    return {
      name: BYPASS_COOKIE,
      value: values[0],
      domain: target.hostname,
      path: '/',
      expires: -1,
      httpOnly: true,
      secure: target.protocol === 'https:',
      sameSite: 'Lax',
    };
  }
  if (status >= 200 && status < 300 && values.length === 0) return null;
  throw new Error(
    `E2E_BASE_URL ${target.origin}: Deployment Protection bypass answered HTTP ${status} ` +
      `with ${values.length} ${BYPASS_COOKIE} cookie(s); is the bypass secret right?`,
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
