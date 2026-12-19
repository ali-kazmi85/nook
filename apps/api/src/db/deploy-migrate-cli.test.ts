import { describe, expect, it } from 'vitest';
import { CHILD_TEST_TIMEOUT_MS, runNode } from '../test/run-node';
import { testDatabaseUrl } from './test-database';

const databaseUrl = testDatabaseUrl();

/** Runs the build step with only the given env (plus PATH), never the caller's DB URLs. */
function runDeployMigrate(env: Record<string, string>) {
  return runNode(['--import', 'tsx', 'src/db/deploy-migrate-cli.ts'], env);
}

describe('db:migrate:deploy (build step)', { timeout: CHILD_TEST_TIMEOUT_MS }, () => {
  it('is a no-op outside Vercel', async () => {
    const result = await runDeployMigrate({});
    expect(result).toMatchObject({ code: 0 });
    expect(result.stdout).toContain('db migrations: skip');
  });

  it('fails the build when a production deploy has no database URL', async () => {
    const result = await runDeployMigrate({ VERCEL: '1', VERCEL_ENV: 'production' });
    expect(result).toMatchObject({ code: 1, signal: null });
    expect(result.stdout).toContain('DATABASE_URL_UNPOOLED is not set for production');
  });

  it('fails the build when the migration fails', async () => {
    const result = await runDeployMigrate({
      VERCEL: '1',
      VERCEL_ENV: 'preview',
      DATABASE_URL_UNPOOLED: 'postgres://nook:nook@localhost:1/unreachable',
    });
    expect(result).toMatchObject({ code: 1, signal: null });
    expect(result.stdout).not.toContain('applied');
    expect(result.stderr).toContain('db migrations: failed at localhost');
  });

  it.each([
    "'postgresql://nook:SECRETPW@localhost:1/db'",
    'postgresql://nook:SECRETPW@localhost:notaport/db',
  ])('never prints the credentials of a bad URL: %s', async (url) => {
    const result = await runDeployMigrate({
      VERCEL: '1',
      VERCEL_ENV: 'production',
      DATABASE_URL_UNPOOLED: url,
    });
    expect(result).toMatchObject({ code: 1, signal: null });
    expect(`${result.stdout}${result.stderr}`).not.toContain('SECRETPW');
  });

  it('never prints the credentials when the connection fails', async () => {
    const result = await runDeployMigrate({
      VERCEL: '1',
      VERCEL_ENV: 'preview',
      DATABASE_URL_UNPOOLED: 'postgresql://nook:SECRETPW@localhost:1/db',
    });
    expect(result).toMatchObject({ code: 1, signal: null });
    expect(`${result.stdout}${result.stderr}`).not.toContain('SECRETPW');
  });

  it.skipIf(!databaseUrl)('migrates DATABASE_URL_UNPOOLED on a preview build', async () => {
    const result = await runDeployMigrate({
      VERCEL: '1',
      VERCEL_ENV: 'preview',
      DATABASE_URL_UNPOOLED: databaseUrl as string,
    });
    expect(result).toMatchObject({ code: 0 });
    expect(result.stdout).toContain('db migrations: migrating preview database at localhost');
    expect(result.stdout).toContain('db migrations: applied (node-postgres)');
  });
});
