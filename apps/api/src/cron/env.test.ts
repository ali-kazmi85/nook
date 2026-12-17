import { describe, expect, it } from 'vitest';
import { lazyCronFromEnv } from './env';

describe('lazyCronFromEnv', () => {
  it('reads CRON_SECRET from the environment on every call', () => {
    const env: NodeJS.ProcessEnv = {};
    const deps = lazyCronFromEnv(env);
    expect(deps().secret).toBeUndefined();

    env.CRON_SECRET = 'configured-later-secret';
    expect(deps().secret).toBe('configured-later-secret');
  });

  it('has no job to run without DATABASE_URL', () => {
    expect(lazyCronFromEnv({ CRON_SECRET: 'x'.repeat(32) })().compactIdle).toBeNull();
  });

  it('offers the job with DATABASE_URL, without connecting until it runs', () => {
    const deps = lazyCronFromEnv({ DATABASE_URL: 'postgres://nook:nook@localhost:1/none' });
    expect(deps().compactIdle).toBeTypeOf('function');
  });
});
