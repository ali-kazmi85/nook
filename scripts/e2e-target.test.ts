import { describe, expect, it } from 'vitest';
import {
  browserBypassHeaders,
  checkTargetEnvironment,
  e2eTarget,
  PRODUCTION_URL,
  requestBypassHeaders,
  smokeTarget,
} from './e2e-target.mjs';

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
    // The production branch's alias serves the production deployment.
    'https://nook-git-main-ali-kazmi-s-projects.vercel.app',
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

describe('the environment a target reports on /api/health', () => {
  const preview = new URL('https://nook-8z9wvlotq-ali-kazmi-s-projects.vercel.app');
  const local = new URL('http://localhost:4290');

  it('lets a Vercel deployment through only when it says preview', () => {
    expect(() => checkTargetEnvironment(preview, 'preview')).not.toThrow();
    for (const environment of ['production', 'development', 'local', undefined, 42]) {
      expect(() => checkTargetEnvironment(preview, environment)).toThrow(/reports environment/);
    }
  });

  it('lets this machine through unless it says production', () => {
    for (const environment of ['local', 'preview', 'development']) {
      expect(() => checkTargetEnvironment(local, environment)).not.toThrow();
    }
    expect(() => checkTargetEnvironment(local, 'production')).toThrow(/reports environment/);
  });
});

describe('production smoke target (SMOKE_BASE_URL)', () => {
  it('is production when unset or empty', () => {
    expect(PRODUCTION_URL).toBe('https://nook-dun-five.vercel.app');
    expect(smokeTarget(undefined).href).toBe(`${PRODUCTION_URL}/`);
    expect(smokeTarget('').href).toBe(`${PRODUCTION_URL}/`);
  });

  it.each([
    'https://nook-dun-five.vercel.app',
    'https://nook-8z9wvlotq-ali-kazmi-s-projects.vercel.app',
    'http://localhost:4173',
    'http://127.0.0.1:4173',
  ])('accepts https or this machine: %s', (url) => {
    expect(smokeTarget(url).href).toBe(new URL(url).href);
  });

  it('refuses plain http anywhere else', () => {
    expect(() => smokeTarget('http://nook-dun-five.vercel.app')).toThrow(/https or localhost/);
  });
});
