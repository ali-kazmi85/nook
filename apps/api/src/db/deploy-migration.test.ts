import { describe, expect, it } from 'vitest';
import { deployMigrationDecision, deployMigrationPlan } from './deploy-migration';

const UNPOOLED = 'postgresql://u:secret@ep-x.us-east-1.aws.neon.tech/db?sslmode=require';
const POOLED = 'postgresql://u:secret@ep-x-pooler.us-east-1.aws.neon.tech/db?sslmode=require';

describe('deployMigrationPlan', () => {
  it.each(['production', 'preview'] as const)(
    'migrates DATABASE_URL_UNPOOLED, not the pooled URL, on a Vercel %s build',
    (target) => {
      const env = {
        VERCEL: '1',
        VERCEL_ENV: target,
        DATABASE_URL: POOLED,
        DATABASE_URL_UNPOOLED: UNPOOLED,
      };
      expect(deployMigrationPlan(env)).toEqual({ action: 'migrate', url: UNPOOLED, target });
    },
  );

  it.each([{}, { DATABASE_URL: POOLED, DATABASE_URL_UNPOOLED: UNPOOLED }, { CI: 'true' }])(
    'never migrates outside Vercel (local and CI builds): %o',
    (env) => {
      expect(deployMigrationPlan(env).action).toBe('skip');
    },
  );

  it('skips a Vercel development build', () => {
    expect(
      deployMigrationPlan({
        VERCEL: '1',
        VERCEL_ENV: 'development',
        DATABASE_URL_UNPOOLED: UNPOOLED,
      }).action,
    ).toBe('skip');
  });

  it.each(['production', 'preview'])('fails a %s build with no DATABASE_URL_UNPOOLED', (target) => {
    expect(deployMigrationPlan({ VERCEL: '1', VERCEL_ENV: target, DATABASE_URL: POOLED })).toEqual({
      action: 'fail',
      reason: `DATABASE_URL_UNPOOLED is not set for ${target}`,
    });
  });

  it.each([{ VERCEL: '1' }, { VERCEL: '1', VERCEL_ENV: 'staging' }])(
    'fails closed on an unknown Vercel environment: %o',
    (env) => {
      expect(deployMigrationPlan({ ...env, DATABASE_URL_UNPOOLED: UNPOOLED }).action).toBe('fail');
    },
  );
});

describe('deployMigrationDecision', () => {
  it('logs the target and host without credentials', () => {
    const line = deployMigrationDecision({ action: 'migrate', url: UNPOOLED, target: 'preview' });
    expect(line).toBe('db migrations: migrating preview database at ep-x.us-east-1.aws.neon.tech');
    expect(line).not.toContain('secret');
  });

  it('logs why it skipped or failed', () => {
    expect(deployMigrationDecision(deployMigrationPlan({}))).toBe(
      'db migrations: skip (not a Vercel build (VERCEL and VERCEL_ENV unset))',
    );
  });
});
