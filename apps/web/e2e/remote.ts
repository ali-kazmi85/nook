import { e2eTarget } from '../../../scripts/e2e-target.mjs';

/**
 * Running the realtime e2e against a deployed build (#67) instead of a local one:
 * `E2E_BASE_URL=https://<preview-deployment> pnpm test:e2e`. Then no local servers
 * start, only `realtime.spec.ts` runs (Chromium), and boards are created through the
 * boards API. The URL must be a Vercel preview deployment or localhost; anything else,
 * production above all, fails at config load (`scripts/e2e-target.mjs`), since a run
 * creates boards in the target's database and spends its Redis quota. For a preview
 * behind Vercel Deployment Protection, also export `VERCEL_AUTOMATION_BYPASS_SECRET`
 * (as for `pnpm spike:ws`).
 */
export const remoteBaseUrl = process.env.E2E_BASE_URL
  ? e2eTarget(process.env.E2E_BASE_URL).origin
  : undefined;

/**
 * Headers that let requests through Deployment Protection. The bypass cookie Vercel
 * sets in reply also covers the requests a page makes on its own, its sockets included.
 */
export function bypassHeaders(): Record<string, string> {
  const secret = process.env.VERCEL_AUTOMATION_BYPASS_SECRET;
  return secret
    ? { 'x-vercel-protection-bypass': secret, 'x-vercel-set-bypass-cookie': 'true' }
    : {};
}
