import { healthResponseSchema, type HealthResponse } from '@nook/shared';

export async function fetchHealth(signal?: AbortSignal): Promise<HealthResponse> {
  const res = await fetch('/api/health', signal ? { signal } : {});
  if (!res.ok) throw new Error(`Health check failed with HTTP ${res.status}`);
  return healthResponseSchema.parse(await res.json());
}
