/**
 * `REDIS_URL` for integration tests, only when it points at a local server
 * (the CI service container or a local Docker Redis), never a hosted one.
 */
export function localRedisUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (!env.REDIS_URL) return undefined;
  const { hostname } = new URL(env.REDIS_URL);
  return ['localhost', '127.0.0.1', '::1', '[::1]'].includes(hostname) ? env.REDIS_URL : undefined;
}
