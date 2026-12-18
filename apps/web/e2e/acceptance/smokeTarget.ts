import { waitForVersion } from '../../../../scripts/e2e-target.mjs';
import { requestHeaders, smokeBaseUrl } from '../remote';

/** How long the smoke waits for the target to be healthy and serve the deploy under test. */
const WAIT_MS = 180_000;
const POLL_MS = 10_000;

/**
 * Global setup for the production smoke (#26): the target must answer `/api/health`
 * before any spec opens a board. With `SMOKE_EXPECT_VERSION` (the deploy's commit sha,
 * set by the workflow), it also waits until the target reports that version (the
 * sha's first 7 characters, `appVersion`), so the smoke tests the deploy that
 * triggered it and not the one before.
 */
export default async function checkSmokeTarget(): Promise<void> {
  if (!smokeBaseUrl) return;
  const health = new URL('/api/health', smokeBaseUrl);
  await waitForVersion({
    fetchHealth: () => fetch(health, { headers: requestHeaders, redirect: 'manual' }),
    expected: process.env.SMOKE_EXPECT_VERSION?.slice(0, 7),
    timeoutMs: WAIT_MS,
    pollMs: POLL_MS,
  });
}
