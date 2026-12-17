import { healthResponseSchema } from '@nook/shared';
import { checkTargetEnvironment, e2eTarget } from '../../../scripts/e2e-target.mjs';
import { remoteBaseUrl, requestHeaders } from './remote';

/**
 * Global setup for a run against a deployed build (#67): before any board is created,
 * asks the target which environment it is and stops the run unless that's a preview
 * (or, on this machine, anything but production). The host check in `remote.ts` can't
 * tell a production deployment's hash URL from a preview's; this can.
 */
export default async function checkRemoteTarget(): Promise<void> {
  if (!remoteBaseUrl) return;
  const target = e2eTarget(remoteBaseUrl);
  const response = await fetch(new URL('/api/health', target), {
    headers: requestHeaders,
    redirect: 'manual',
  });
  if (!response.ok) {
    throw new Error(`E2E_BASE_URL ${target.origin}: /api/health answered HTTP ${response.status}`);
  }
  const health = healthResponseSchema.partial().safeParse(await response.json());
  checkTargetEnvironment(target, health.success ? health.data.environment : undefined);
}
