import { healthResponseSchema } from '@nook/shared';
import { requestHeaders, smokeBaseUrl } from '../remote';

/** How long the smoke waits for production to serve the deploy under test. */
const VERSION_WAIT_MS = 180_000;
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
  const expected = process.env.SMOKE_EXPECT_VERSION?.slice(0, 7);
  const deadline = Date.now() + VERSION_WAIT_MS;
  for (;;) {
    const version = await reportedVersion(smokeBaseUrl);
    if (!expected || version === expected) return;
    if (Date.now() > deadline) {
      throw new Error(`${smokeBaseUrl} still serves ${version}, not ${expected}`);
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

async function reportedVersion(baseUrl: string): Promise<string> {
  const response = await fetch(new URL('/api/health', baseUrl), {
    headers: requestHeaders,
    redirect: 'manual',
  });
  if (!response.ok) throw new Error(`${baseUrl}: /api/health answered HTTP ${response.status}`);
  return healthResponseSchema.parse(await response.json()).version;
}
