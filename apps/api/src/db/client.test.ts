import { describe, expect, it } from 'vitest';
import { driverFor, requireDatabaseUrl } from './client';

describe('driverFor', () => {
  it.each([
    'postgres://nook:nook@localhost:5432/nook',
    'postgresql://u:p@127.0.0.1/db',
    'postgres://u:p@[::1]:5432/db',
  ])('uses node-postgres for local %s', (url) => {
    expect(driverFor(url)).toBe('node-postgres');
  });

  it('uses the pooled Neon driver for remote hosts', () => {
    expect(
      driverFor('postgresql://u:p@ep-x-pooler.us-east-2.aws.neon.tech/db?sslmode=require'),
    ).toBe('neon');
  });
});

describe('requireDatabaseUrl', () => {
  it('returns DATABASE_URL', () => {
    expect(requireDatabaseUrl({ DATABASE_URL: 'postgres://localhost/x' })).toBe(
      'postgres://localhost/x',
    );
  });

  it('throws a helpful error when unset', () => {
    expect(() => requireDatabaseUrl({})).toThrow(/DATABASE_URL is not set/);
  });
});
