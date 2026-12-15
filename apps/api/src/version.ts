/** Short commit sha on Vercel, `dev` everywhere else. */
export function appVersion(env: NodeJS.ProcessEnv = process.env): string {
  return env.VERCEL_GIT_COMMIT_SHA?.slice(0, 7) || 'dev';
}
