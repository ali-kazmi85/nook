import { mkdir, rm, writeFile } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import type { FullConfig } from '@playwright/test';
import { healthResponseSchema } from '@nook/shared';
import {
  bypassCookie,
  checkTargetEnvironment,
  e2eTarget,
  expectedVersion,
  waitForVersion,
} from '../../../scripts/e2e-target.mjs';
import { remoteBaseUrl, requestHeaders, sendsBypass } from './remote';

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
 * yet any, is never tested in its place. With a bypass secret, it then trades the
 * secret for Vercel's bypass cookie, which the browser contexts carry instead (their
 * `storageState`), and removes the cookie's file when the run ends.
 */
export default async function checkRemoteTarget(
  config: FullConfig,
): Promise<(() => Promise<void>) | undefined> {
  if (!remoteBaseUrl) return undefined;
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
  if (!sendsBypass) return undefined;

  // The folder is removed whole, so only ever one named `*-bypass` (playwright.config.ts).
  const statePath = config.projects[0]?.use.storageState;
  const stateDir = typeof statePath === 'string' ? dirname(statePath) : '';
  if (
    typeof statePath !== 'string' ||
    basename(statePath) !== 'state.json' ||
    !/^[\w.-]+-bypass$/.test(basename(stateDir))
  ) {
    throw new Error('the preview project needs a storageState of <folder>-bypass/state.json');
  }
  const reply = await fetch(health, {
    headers: { ...requestHeaders, 'x-vercel-set-bypass-cookie': 'true' },
    redirect: 'manual',
  });
  const cookie = bypassCookie(target, reply.status, reply.headers.getSetCookie());
  // A fresh folder only this user can enter, whatever an earlier run left there. Neither
  // step accepts what someone else may create in between (the folder, or a symlink in
  // place of the file): `mkdir` without `recursive` and the `wx` flag both fail instead.
  await rm(stateDir, { recursive: true, force: true });
  await mkdir(stateDir, { mode: 0o700 });
  await writeFile(statePath, JSON.stringify({ cookies: cookie ? [cookie] : [], origins: [] }), {
    flag: 'wx',
    mode: 0o600,
  });
  return () => rm(stateDir, { recursive: true, force: true });
}
