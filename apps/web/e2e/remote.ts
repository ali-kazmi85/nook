import { BOARD_NAME_MAX_LENGTH } from '@nook/shared';
import {
  browserBypassHeaders,
  e2eTarget,
  requestBypassHeaders,
  smokeBoardSuffix,
  smokeTarget,
} from '../../../scripts/e2e-target.mjs';

/**
 * Running the realtime e2e against a deployed build (#67) instead of a local one:
 * `E2E_BASE_URL=https://<preview-deployment> pnpm test:e2e`. Then no local servers
 * start, only `realtime.spec.ts` and the acceptance specs that need no local server
 * run (Chromium), and boards are created through the boards API. A run creates boards
 * in the target's database and spends its Redis quota, so it is kept off production
 * twice (`scripts/e2e-target.mjs`): the host must be a Vercel preview's or localhost,
 * checked at config load, and the target's `/api/health` must report a preview
 * environment, checked by the global setup (`remoteTarget.ts`) before any board is
 * created. Only the second catches a production deployment's own hash URL. For a
 * preview behind Vercel Deployment Protection, also export
 * `VERCEL_AUTOMATION_BYPASS_SECRET` (as for `pnpm spike:ws`): only the runner's own
 * requests (Node's `fetch`) send it, and the browser contexts carry the bypass cookie the
 * global setup gets with it (#166), since Playwright prints a failed request's headers.
 */
export const remoteBaseUrl = process.env.E2E_BASE_URL
  ? e2eTarget(process.env.E2E_BASE_URL).origin
  : undefined;

/**
 * The production smoke (#26): `pnpm smoke:prod` sets `NOOK_SMOKE` and runs AC-01, AC-02,
 * AC-04 and AC-05 against production, or against `SMOKE_BASE_URL` (a local stack, to
 * try it). It never creates a fresh board: each spec uses its own
 * `smoke-ac0N-<SMOKE_BOARD_SUFFIX>` board (`acceptance/acceptanceBoard.ts`).
 */
const smokeTargetUrl = process.env.NOOK_SMOKE ? smokeTarget(process.env.SMOKE_BASE_URL) : undefined;
export const smokeBaseUrl = smokeTargetUrl?.origin;
/** The unguessable part of the smoke's board names (`scripts/e2e-target.mjs`). */
export const smokeSuffix = smokeTargetUrl
  ? smokeBoardSuffix(smokeTargetUrl, process.env.SMOKE_BOARD_SUFFIX, BOARD_NAME_MAX_LENGTH)
  : undefined;

if (remoteBaseUrl && smokeBaseUrl) {
  throw new Error('Set E2E_BASE_URL (preview e2e) or NOOK_SMOKE (production smoke), not both');
}

/** A deployed build, either way: no test hooks, and boards come from its API. */
export const deployedBaseUrl = remoteBaseUrl ?? smokeBaseUrl;

const secret = process.env.VERCEL_AUTOMATION_BYPASS_SECRET;
/** Whether a run passes Deployment Protection (a bypass secret is set). */
export const sendsBypass = Boolean(secret);
/** Deployment Protection headers for the production smoke's browser contexts. */
export const browserHeaders = browserBypassHeaders(secret);
/** Deployment Protection headers for the runner's own requests (Node's `fetch`). */
export const requestHeaders = requestBypassHeaders(secret);
