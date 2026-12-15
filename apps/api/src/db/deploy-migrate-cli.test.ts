import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { testDatabaseUrl } from './test-database';

const apiDir = fileURLToPath(new URL('../..', import.meta.url));
const databaseUrl = testDatabaseUrl();

/** Runs the build step with only the given env (plus PATH), never the caller's DB URLs. */
async function runDeployMigrate(env: Record<string, string>) {
  try {
    const { stdout } = await promisify(execFile)(
      'pnpm',
      ['exec', 'tsx', 'src/db/deploy-migrate-cli.ts'],
      { cwd: apiDir, env: { PATH: process.env.PATH ?? '', ...env } },
    );
    return { code: 0, stdout };
  } catch (error) {
    const { code, stdout } = error as { code: number; stdout: string };
    return { code, stdout };
  }
}

describe('db:migrate:deploy (build step)', () => {
  it('is a no-op outside Vercel', async () => {
    const result = await runDeployMigrate({});
    expect(result).toMatchObject({ code: 0 });
    expect(result.stdout).toContain('db migrations: skip');
  });

  it('fails the build when a production deploy has no database URL', async () => {
    const result = await runDeployMigrate({ VERCEL: '1', VERCEL_ENV: 'production' });
    expect(result.code).not.toBe(0);
    expect(result.stdout).toContain('DATABASE_URL_UNPOOLED is not set for production');
  });

  it('fails the build when the migration fails', async () => {
    const result = await runDeployMigrate({
      VERCEL: '1',
      VERCEL_ENV: 'preview',
      DATABASE_URL_UNPOOLED: 'postgres://nook:nook@localhost:1/unreachable',
    });
    expect(result.code).not.toBe(0);
    expect(result.stdout).not.toContain('applied');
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
