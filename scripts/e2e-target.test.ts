import { describe, expect, it } from 'vitest';
import { browserBypassHeaders, e2eTarget, requestBypassHeaders } from './e2e-target.mjs';

describe('realtime e2e target (E2E_BASE_URL)', () => {
  it.each([
    'https://nook-8z9wvlotq-ali-kazmi-s-projects.vercel.app',
    'https://nook-git-t-67-gateway-production-ali-kazmi-s-projects.vercel.app/',
    'http://localhost:4290',
    'http://127.0.0.1:4173',
  ])('accepts a preview deployment or this machine: %s', (url) => {
    expect(e2eTarget(url).href).toBe(new URL(url).href);
  });

  it.each([
    'https://nook-dun-five.vercel.app',
    'https://nook-dun-five.vercel.app/b/anything',
    'http://nook-dun-five.vercel.app',
  ])('refuses production: %s', (url) => {
    expect(() => e2eTarget(url)).toThrow(/is production/);
  });

  it.each([
    'https://nook.example.com',
    'https://example.vercel.app',
    'http://nook-8z9wvlotq-ali-kazmi-s-projects.vercel.app',
    'https://nook-8z9wvlotq-ali-kazmi-s-projects.vercel.app.evil.test',
  ])('refuses anything else: %s', (url) => {
    expect(() => e2eTarget(url)).toThrow(/must be a Vercel preview/);
  });

  it('refuses a value that is not a URL', () => {
    expect(() => e2eTarget('nook-dun-five.vercel.app')).toThrow();
  });
});

describe('Deployment Protection bypass headers', () => {
  it('asks for the bypass cookie only from the browser, which keeps cookies', () => {
    expect(browserBypassHeaders('s3cret')).toEqual({
      'x-vercel-protection-bypass': 's3cret',
      'x-vercel-set-bypass-cookie': 'true',
    });
    expect(requestBypassHeaders('s3cret')).toEqual({ 'x-vercel-protection-bypass': 's3cret' });
  });

  it('sends nothing without a secret', () => {
    expect(browserBypassHeaders(undefined)).toEqual({});
    expect(requestBypassHeaders('')).toEqual({});
  });
});
