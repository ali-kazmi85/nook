import { describe, expect, it } from 'vitest';
import { deployMigrationDecision, deployMigrationPlan, migrationFailure } from './deploy-migration';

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
      expect(deployMigrationPlan(env)).toEqual({
        action: 'migrate',
        url: UNPOOLED,
        host: 'ep-x.us-east-1.aws.neon.tech',
        target,
      });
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

describe('deployMigrationPlan with a malformed DATABASE_URL_UNPOOLED', () => {
  it.each([
    "'postgresql://u:secret@ep-x.neon.tech/db'",
    'postgresql://u:secret@/db',
    'https://u:secret@ep-x.neon.tech/db',
    'u:secret@ep-x.neon.tech/db',
    'not a url secret',
  ])('fails without echoing the value: %s', (url) => {
    const plan = deployMigrationPlan({
      VERCEL: '1',
      VERCEL_ENV: 'production',
      DATABASE_URL_UNPOOLED: url,
    });
    expect(plan).toEqual({
      action: 'fail',
      reason: 'DATABASE_URL_UNPOOLED is not a valid postgres:// URL',
    });
    expect(deployMigrationDecision(plan)).not.toContain('secret');
  });

  it('accepts both postgres: and postgresql: URLs', () => {
    const env = { VERCEL: '1', VERCEL_ENV: 'preview' };
    for (const url of ['postgres://u:p@h/db', 'postgresql://u:p@h/db']) {
      expect(deployMigrationPlan({ ...env, DATABASE_URL_UNPOOLED: url }).action).toBe('migrate');
    }
  });
});

describe('migrationFailure', () => {
  const url = 'postgresql://neondb_owner:p%40ss%2Fw0rd@ep-x.us-east-1.aws.neon.tech/db';

  it('masks the URL and its user info wherever an error quotes them', () => {
    const error = Object.assign(
      new Error(`connect to ${url} failed for neondb_owner with p@ss/w0rd (p%40ss%2Fw0rd)`),
      { code: 'ECONNREFUSED', input: url },
    );
    const line = migrationFailure(error, url);
    expect(line).toBe(
      'db migrations: failed at ep-x.us-east-1.aws.neon.tech [ECONNREFUSED]: connect to *** failed for *** with *** (***)',
    );
  });

  it('still masks the password when the username has a malformed escape', () => {
    const bad = 'postgresql://us%zzer:SECRET%41PW@h.neon.tech/db';
    const error = new Error(`auth failed for us%zzer with SECRET%41PW and SECRETAPW`);
    const line = migrationFailure(error, bad);
    expect(line).toBe('db migrations: failed at h.neon.tech: auth failed for *** with *** and ***');
  });

  it('prints only the message, not properties or causes', () => {
    const error = new Error('boom', { cause: new Error(url) });
    expect(migrationFailure(error, url)).toBe(
      'db migrations: failed at ep-x.us-east-1.aws.neon.tech: boom',
    );
    expect(migrationFailure('plain', url)).toContain(': plain');
  });
});

describe('deployMigrationDecision', () => {
  it('logs the target and host without credentials', () => {
    const line = deployMigrationDecision(
      deployMigrationPlan({ VERCEL: '1', VERCEL_ENV: 'preview', DATABASE_URL_UNPOOLED: UNPOOLED }),
    );
    expect(line).toBe('db migrations: migrating preview database at ep-x.us-east-1.aws.neon.tech');
    expect(line).not.toContain('secret');
  });

  it('logs why it skipped or failed', () => {
    expect(deployMigrationDecision(deployMigrationPlan({}))).toBe(
      'db migrations: skip (not a Vercel build (VERCEL and VERCEL_ENV unset))',
    );
  });
});
