// Which deployments the realtime e2e may run against (`E2E_BASE_URL`, #67). Each run
// creates boards through the target's API and spends its Redis quota, so production
// is never a target: only a Vercel preview deployment or this machine.

/** Production's host. Refused even if it ever matched a preview pattern. */
export const PRODUCTION_HOSTS = ['nook-dun-five.vercel.app'];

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
  if (PRODUCTION_HOSTS.includes(host)) {
    throw new Error(`E2E_BASE_URL is production (${host}); use a preview deployment`);
  }
  if (LOCAL_HOSTS.includes(host)) return target;
  if (target.protocol === 'https:' && PREVIEW_HOST.test(host)) return target;
  throw new Error(
    `E2E_BASE_URL must be a Vercel preview (https://<project>-<hash>-<team>.vercel.app or ` +
      `https://<project>-git-<branch>-<team>.vercel.app) or localhost, not ${url}`,
  );
}
