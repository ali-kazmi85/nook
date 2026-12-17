import {
  browserBypassHeaders,
  e2eTarget,
  requestBypassHeaders,
} from '../../../scripts/e2e-target.mjs';

/**
 * Running the realtime e2e against a deployed build (#67) instead of a local one:
 * `E2E_BASE_URL=https://<preview-deployment> pnpm test:e2e`. Then no local servers
 * start, only `realtime.spec.ts` runs (Chromium), and boards are created through the
 * boards API. A run creates boards in the target's database and spends its Redis
 * quota, so it is kept off production twice (`scripts/e2e-target.mjs`): the host must
 * be a Vercel preview's or localhost, checked at config load, and the target's
 * `/api/health` must report a preview environment, checked by the global setup
 * (`remoteTarget.ts`) before any board is created. Only the second catches a
 * production deployment's own hash URL. For a preview
 * behind Vercel Deployment Protection, also export `VERCEL_AUTOMATION_BYPASS_SECRET`
 * (as for `pnpm spike:ws`).
 */
export const remoteBaseUrl = process.env.E2E_BASE_URL
  ? e2eTarget(process.env.E2E_BASE_URL).origin
  : undefined;

const secret = process.env.VERCEL_AUTOMATION_BYPASS_SECRET;
/** Deployment Protection headers for the browser contexts. */
export const browserHeaders = browserBypassHeaders(secret);
/** Deployment Protection headers for the runner's own requests (Node's `fetch`). */
export const requestHeaders = requestBypassHeaders(secret);
