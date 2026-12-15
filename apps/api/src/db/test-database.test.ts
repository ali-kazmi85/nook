import { describe, expect, it } from 'vitest';
import { testDatabaseUrl } from './test-database';

describe('testDatabaseUrl', () => {
  it('uses a localhost DATABASE_URL', () => {
    const url = 'postgres://nook:nook@localhost:5432/nook';
    expect(testDatabaseUrl({ DATABASE_URL: url })).toBe(url);
  });

  it('ignores a remote (Neon) DATABASE_URL', () => {
    expect(
      testDatabaseUrl({ DATABASE_URL: 'postgresql://u:p@ep-x-pooler.aws.neon.tech/db' }),
    ).toBeUndefined();
  });

  it('is undefined when DATABASE_URL is unset', () => {
    expect(testDatabaseUrl({})).toBeUndefined();
  });
});
