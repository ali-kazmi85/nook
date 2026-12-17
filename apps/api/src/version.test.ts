import { describe, expect, it } from 'vitest';
import { appEnvironment, appVersion } from './version';

describe('appVersion', () => {
  it('uses the short Vercel commit sha when present', () => {
    expect(appVersion({ VERCEL_GIT_COMMIT_SHA: '0123456789abcdef' })).toBe('0123456');
  });

  it('falls back to dev', () => {
    expect(appVersion({})).toBe('dev');
    expect(appVersion({ VERCEL_GIT_COMMIT_SHA: '' })).toBe('dev');
  });
});

describe('appEnvironment', () => {
  it('reports the Vercel environment', () => {
    expect(appEnvironment({ VERCEL: '1', VERCEL_ENV: 'production' })).toBe('production');
    expect(appEnvironment({ VERCEL: '1', VERCEL_ENV: 'preview' })).toBe('preview');
  });

  it('falls back to local', () => {
    expect(appEnvironment({})).toBe('local');
    expect(appEnvironment({ VERCEL_ENV: '' })).toBe('local');
  });
});
