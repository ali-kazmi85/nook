import { healthResponseSchema } from '@nook/shared';
import {
  checkTargetEnvironment,
  e2eTarget,
  expectedVersion,
  waitForVersion,
} from '../../../scripts/e2e-target.mjs';
import { remoteBaseUrl, requestHeaders } from './remote';

/** How long a run waits for the target to serve `E2E_EXPECT_VERSION`, as the smoke does. */
const WAIT_MS = 180_000;
const POLL_MS = 10_000;

/**
 * Global setup for a run against a deployed build (#67): before any board is created,
 * asks the target which environment it is and stops the run unless that's a preview
 * (or, on this machine, anything but production). The host check in `remote.ts` can't
 * tell a production deployment's hash URL from a preview's; this can. With
 * `E2E_EXPECT_VERSION` (a commit sha, #166), it first waits until the target reports
 * that commit's version, so a branch alias still serving an older deployment, or not
 * yet any, is never tested in its place.
 */
export default async function checkRemoteTarget(): Promise<void> {
  if (!remoteBaseUrl) return;
  const target = e2eTarget(remoteBaseUrl);
  const health = new URL('/api/health', target);
  const fetchHealth = () => fetch(health, { headers: requestHeaders, redirect: 'manual' });
  const expected = expectedVersion(process.env.E2E_EXPECT_VERSION);
  if (expected) {
    await waitForVersion({ fetchHealth, expected, timeoutMs: WAIT_MS, pollMs: POLL_MS });
  }
  const response = await fetchHealth();
  if (!response.ok) {
    throw new Error(`E2E_BASE_URL ${target.origin}: /api/health answered HTTP ${response.status}`);
  }
  const parsed = healthResponseSchema.partial().safeParse(await response.json());
  checkTargetEnvironment(target, parsed.success ? parsed.data.environment : undefined);
}
