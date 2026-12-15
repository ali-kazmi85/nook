import { describe, expect, it } from 'vitest';
import { appVersion } from './version';

describe('appVersion', () => {
  it('uses the short Vercel commit sha when present', () => {
    expect(appVersion({ VERCEL_GIT_COMMIT_SHA: '0123456789abcdef' })).toBe('0123456');
  });

  it('falls back to dev', () => {
    expect(appVersion({})).toBe('dev');
    expect(appVersion({ VERCEL_GIT_COMMIT_SHA: '' })).toBe('dev');
  });
});
