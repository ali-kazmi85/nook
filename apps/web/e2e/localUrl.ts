/**
 * A URL from the shell only if it points at this machine (CI's service containers,
 * local Docker); otherwise empty. Never a hosted Neon or Upstash URL.
 */
export function localUrl(url: string | undefined): string {
  if (!url) return '';
  return ['localhost', '127.0.0.1'].includes(new URL(url).hostname) ? url : '';
}
