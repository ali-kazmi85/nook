import { describe, expect, it } from 'vitest';
import { SPA_SECURITY_HEADERS } from './security-headers.mjs';

const csp = new Map(
  SPA_SECURITY_HEADERS['Content-Security-Policy']?.split('; ').map((directive) => {
    const [name = '', ...sources] = directive.split(' ');
    return [name, sources] as const;
  }),
);

describe('SPA security headers (PRD 5.4, #24)', () => {
  it('runs only the app’s own scripts: no inline code, no eval, no plugins, no <base>', () => {
    expect(csp.get('script-src')).toEqual(["'self'"]);
    expect(csp.get('default-src')).toEqual(["'self'"]);
    expect(csp.get('object-src')).toEqual(["'none'"]);
    expect(csp.get('base-uri')).toEqual(["'none'"]);
    for (const sources of csp.values()) {
      expect(sources).not.toContain("'unsafe-inline'");
      expect(sources).not.toContain("'unsafe-eval'");
    }
  });

  it('connects only to its own origin, and nothing may frame it', () => {
    expect(csp.get('connect-src')).toEqual(["'self'"]);
    expect(csp.get('frame-ancestors')).toEqual(["'none'"]);
    expect(SPA_SECURITY_HEADERS['X-Frame-Options']).toBe('DENY');
  });

  it('never sniffs content types or sends board names in Referer', () => {
    expect(SPA_SECURITY_HEADERS['X-Content-Type-Options']).toBe('nosniff');
    expect(SPA_SECURITY_HEADERS['Referrer-Policy']).toBe('no-referrer');
  });
});
