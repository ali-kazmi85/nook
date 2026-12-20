import type { IncomingHttpHeaders } from 'node:http';
import { describe, expect, it } from 'vitest';
import {
  MAX_LOGGED_HOST,
  originPolicyFromEnv,
  parseAllowedOrigin,
  refuseOrigin,
  SAME_ORIGIN_ONLY,
  type InvalidOriginEvent,
  type OriginPolicy,
  type OriginsEvent,
} from './origin';

const LOOPBACK: OriginPolicy = { allowed: new Set(), allowLoopback: true };

describe('refuseOrigin', () => {
  const host = 'nook.example';

  it.each<[string, IncomingHttpHeaders, string | null]>([
    ['no Origin', { host }, null],
    ['the same host', { host, origin: 'http://nook.example' }, null],
    [
      'the same host, default port on Host',
      { host: 'nook.example:80', origin: 'http://nook.example' },
      null,
    ],
    [
      'the same host over https, without a trusted proxy',
      { host, origin: 'https://nook.example' },
      'not_allowed',
    ],
    [
      'the same host and port',
      { host: 'nook.example:8080', origin: 'http://nook.example:8080' },
      null,
    ],
    ['an uppercase Host', { host: 'NOOK.example', origin: 'http://nook.example' }, null],
    ['an IPv6 host', { host: '[::2]:8080', origin: 'http://[::2]:8080' }, null],
    [
      'a punycode host',
      { host: 'xn--bcher-kva.example', origin: 'http://xn--bcher-kva.example' },
      null,
    ],
    ['no Origin, Sec-Fetch-Site: same-origin', { host, 'sec-fetch-site': 'same-origin' }, null],
    ['no Origin, Sec-Fetch-Site: none', { host, 'sec-fetch-site': 'none' }, null],
    [
      'no Origin, Sec-Fetch-Site: cross-site',
      { host, 'sec-fetch-site': 'cross-site' },
      'cross_site',
    ],
    ['no Origin, Sec-Fetch-Site: same-site', { host, 'sec-fetch-site': 'same-site' }, 'cross_site'],
    ['no Origin, an empty Sec-Fetch-Site', { host, 'sec-fetch-site': '' }, 'cross_site'],
    [
      'no Origin, uppercase Sec-Fetch-Site',
      { host, 'sec-fetch-site': 'SAME-ORIGIN' },
      'cross_site',
    ],
    [
      'no Origin, two Sec-Fetch-Site values',
      { host, 'sec-fetch-site': 'same-origin, cross-site' },
      'cross_site',
    ],
    [
      'an Origin naming the host wins over Sec-Fetch-Site',
      { host, origin: 'http://nook.example', 'sec-fetch-site': 'cross-site' },
      null,
    ],
    ['another site', { host, origin: 'https://evil.example' }, 'not_allowed'],
    ['a subdomain', { host, origin: 'https://a.nook.example' }, 'not_allowed'],
    ['a suffix lookalike', { host, origin: 'https://nook.example.evil' }, 'not_allowed'],
    ['another port', { host, origin: 'https://nook.example:8443' }, 'not_allowed'],
    ['no Host', { origin: 'https://nook.example' }, 'not_allowed'],
    [
      'a Host with a path',
      { host: 'nook.example/x', origin: 'https://nook.example' },
      'not_allowed',
    ],
    [
      'a Host with credentials',
      { host: 'evil@nook.example', origin: 'https://nook.example' },
      'not_allowed',
    ],
    [
      'a Host with a query',
      { host: 'nook.example?', origin: 'https://nook.example' },
      'not_allowed',
    ],
    ['an unparsable Host', { host: 'a b', origin: 'https://nook.example' }, 'not_allowed'],
    [
      'X-Forwarded-Host without a trusted proxy',
      { host: 'internal', 'x-forwarded-host': host, origin: 'https://nook.example' },
      'not_allowed',
    ],
    ['null', { host, origin: 'null' }, 'null'],
    ['empty', { host, origin: '' }, 'malformed'],
    ['whitespace only', { host, origin: '   ' }, 'malformed'],
    ['a trailing slash', { host, origin: 'https://nook.example/' }, 'malformed'],
    ['a path', { host, origin: 'https://nook.example/b/x' }, 'malformed'],
    ['uppercase', { host, origin: 'https://NOOK.example' }, 'malformed'],
    ['an explicit default port', { host, origin: 'https://nook.example:443' }, 'malformed'],
    ['two values', { host, origin: 'https://nook.example, https://evil.example' }, 'malformed'],
    ['leading whitespace', { host, origin: ' https://nook.example' }, 'malformed'],
    ['a non-ASCII host', { host, origin: 'https://bücher.example' }, 'malformed'],
    ['credentials', { host, origin: 'https://u@nook.example' }, 'malformed'],
    ['an extension', { host, origin: 'chrome-extension://abc' }, 'not_allowed'],
    ['a file URL', { host, origin: 'file:///x' }, 'not_allowed'],
    ['a ws URL', { host, origin: 'ws://nook.example' }, 'not_allowed'],
  ])('%s', (_name, headers, expected) => {
    expect(refuseOrigin(headers, SAME_ORIGIN_ONLY, false)?.reason ?? null).toBe(expected);
  });

  it('takes the first X-Forwarded-Host behind a trusted proxy', () => {
    const headers = (forwarded: string) => ({
      host: 'internal',
      'x-forwarded-host': forwarded,
      'x-forwarded-proto': 'https',
      origin: 'https://nook.example',
    });
    expect(refuseOrigin(headers('nook.example'), SAME_ORIGIN_ONLY, true)).toBeNull();
    expect(refuseOrigin(headers('nook.example, proxy'), SAME_ORIGIN_ONLY, true)).toBeNull();
    expect(refuseOrigin(headers('proxy, nook.example'), SAME_ORIGIN_ONLY, true)).not.toBeNull();
  });

  it('admits listed origins exactly', () => {
    const policy = { allowed: new Set(['https://preview.example']), allowLoopback: false };
    const check = (origin: string) => refuseOrigin({ host: 'x', origin }, policy, false);
    expect(check('https://preview.example')).toBeNull();
    expect(check('http://preview.example')?.reason).toBe('not_allowed');
    expect(check('https://preview.example:444')?.reason).toBe('not_allowed');
  });

  it.each([
    ['http://localhost:5173', true],
    ['http://127.0.0.1:4173', true],
    ['http://127.255.0.9', true],
    ['https://[::1]:20000', true],
    ['http://localhost.evil.example', false],
    ['http://127.0.0.1.evil.example', false],
    ['http://128.0.0.1', false],
    ['http://[::2]', false],
  ])('loopback %s allowed: %s (only when the policy allows loopback)', (origin, allowed) => {
    expect(refuseOrigin({ host: 'api:3001', origin }, LOOPBACK, false) === null).toBe(allowed);
    expect(refuseOrigin({ host: 'api:3001', origin }, SAME_ORIGIN_ONLY, false)).not.toBeNull();
  });

  it('reports the scheme class and a capped hostname, never the raw header', () => {
    expect(
      refuseOrigin({ host: 'a', origin: 'https://evil.example:9' }, SAME_ORIGIN_ONLY, false),
    ).toEqual({ reason: 'not_allowed', scheme: 'https', host: 'evil.example' });
    expect(
      refuseOrigin({ host: 'a', origin: 'chrome-extension://abc' }, SAME_ORIGIN_ONLY, false),
    ).toEqual({ reason: 'not_allowed', scheme: 'other' });
    const long = `http://${'a'.repeat(60)}.${'b'.repeat(60)}.${'c'.repeat(60)}.${'d'.repeat(60)}.${'e'.repeat(60)}`;
    const refusal = refuseOrigin({ host: 'a', origin: long }, SAME_ORIGIN_ONLY, false);
    expect(refusal).toMatchObject({ reason: 'not_allowed', scheme: 'http' });
    expect(refusal && 'host' in refusal && refusal.host.length).toBe(MAX_LOGGED_HOST);
  });

  /** A small seeded PRNG (mulberry32), so a failure names a reproducible seed. */
  function rng(seed: number) {
    let a = seed;
    return () => {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  it('agrees with a model over generated Origin, Host, proxy and Sec-Fetch-Site headers (600 seeds)', () => {
    const schemes = ['http', 'https', 'HTTP', 'ws', 'ftp', 'chrome-extension'];
    const hosts = [
      'nook.example',
      'NOOK.example',
      'evil.example',
      'localhost',
      '127.0.0.1',
      '[::1]',
    ];
    const ports = ['', ':80', ':443', ':8080', ':'];
    const suffixes = ['', '/', '/x', '?q', '#h', ' '];
    const protos = [undefined, 'http', 'https', 'HTTPS', 'ws', 'https, http', ''];
    const fetchSites = [undefined, 'same-origin', 'none', 'same-site', 'cross-site', 'x', ''];
    const defaultPort: Record<string, string> = { http: '80', https: '443' };
    const outcomes = new Map<string | null, number>();
    for (let seed = 0; seed < 600; seed += 1) {
      const pick = <T>(list: readonly T[], r: () => number) =>
        list[Math.floor(r() * list.length)] as T;
      const r = rng(seed);
      const trustProxy = r() < 0.5;
      const proto = pick(protos, r);
      const fetchSite = pick(fetchSites, r);
      const optional = {
        ...(proto === undefined ? {} : { 'x-forwarded-proto': proto }),
        ...(fetchSite === undefined ? {} : { 'sec-fetch-site': fetchSite }),
      };
      // One seed in six sends no Origin at all.
      if (r() < 1 / 6) {
        const headers = { host: 'nook.example', ...optional };
        const actual = refuseOrigin(headers, SAME_ORIGIN_ONLY, trustProxy);
        const expected =
          fetchSite === undefined || fetchSite === 'same-origin' || fetchSite === 'none'
            ? null
            : 'cross_site';
        expect(actual?.reason ?? null, `seed ${seed}: ${JSON.stringify(headers)}`).toBe(expected);
        outcomes.set(expected, (outcomes.get(expected) ?? 0) + 1);
        continue;
      }
      // Half the seeds draw a browser-shaped Origin for a Host of the same name, so
      // admissions turn up as often as refusals.
      const aligned = r() < 0.5;
      const scheme = pick(aligned ? ['http', 'https'] : schemes, r);
      const oHost = pick(aligned ? hosts.filter((h) => h === h.toLowerCase()) : hosts, r);
      const oPort = pick(aligned ? ['', ':8080'] : ports, r);
      const suffix = aligned ? '' : pick(suffixes, r);
      const hHost = aligned ? pick([oHost, oHost.toUpperCase()], r) : pick(hosts, r);
      const hPort = pick(ports, r);
      const loopback = r() < 0.5;
      const origin = `${scheme}://${oHost}${oPort}${suffix}`;
      const headers = { host: `${hHost}${hPort}`, origin, ...optional };
      const actual = refuseOrigin(headers, loopback ? LOOPBACK : SAME_ORIGIN_ONLY, trustProxy);

      // The model: what a browser could have sent, and whether it names the host and
      // the scheme the request arrived over.
      const lower = scheme.toLowerCase();
      const http = lower === 'http' || lower === 'https';
      const canonical =
        http &&
        scheme === lower &&
        oHost === oHost.toLowerCase() &&
        oPort !== ':' &&
        oPort !== `:${defaultPort[lower]}` &&
        suffix === '';
      const forwarded = proto?.split(',')[0]?.trim().toLowerCase();
      const arrivedOver = !trustProxy
        ? 'http'
        : forwarded === 'http' || forwarded === 'https'
          ? forwarded
          : null;
      const effective = (port: string) =>
        port === '' || port === ':' ? defaultPort[lower] : port.slice(1);
      const sameHost =
        lower === arrivedOver &&
        oHost === hHost.toLowerCase() &&
        effective(oPort) === effective(hPort);
      const isLoop = ['localhost', '127.0.0.1', '[::1]'].includes(oHost);
      const expected = !http
        ? 'not_allowed'
        : !canonical
          ? 'malformed'
          : sameHost || (loopback && isLoop)
            ? null
            : 'not_allowed';
      expect(actual?.reason ?? null, `seed ${seed}: ${JSON.stringify(headers)}`).toBe(expected);
      outcomes.set(expected, (outcomes.get(expected) ?? 0) + 1);
    }
    // Every outcome turns up often enough for the model to mean something.
    for (const outcome of [null, 'malformed', 'not_allowed', 'cross_site']) {
      expect(outcomes.get(outcome) ?? 0, String(outcome)).toBeGreaterThan(20);
    }
  });
});

describe('parseAllowedOrigin', () => {
  it.each([
    ['https://preview.example', 'https://preview.example'],
    ['https://preview.example/', 'https://preview.example'],
    ['HTTPS://Preview.Example', 'https://preview.example'],
    ['http://localhost:4173', 'http://localhost:4173'],
    ['https://preview.example:443', 'https://preview.example'],
    ['https://bücher.example', 'https://xn--bcher-kva.example'],
  ])('accepts %s as %s', (entry, origin) => {
    expect(parseAllowedOrigin(entry)).toEqual({ origin });
  });

  it.each([
    ['https://*.vercel.app', 'wildcard'],
    ['*', 'wildcard'],
    ['preview.example', 'unparsable'],
    ['', 'unparsable'],
    ['https://a b', 'unparsable'],
    ['ftp://preview.example', 'scheme'],
    ['wss://preview.example', 'scheme'],
    ['https://preview.example/app', 'not_origin'],
    ['https://preview.example?x', 'not_origin'],
    ['https://preview.example#x', 'not_origin'],
    ['https://u:p@preview.example', 'not_origin'],
    ['https://https://preview.example', 'not_origin'],
  ])('refuses %s (%s)', (entry, reason) => {
    expect(parseAllowedOrigin(entry)).toEqual({ reason });
  });
});

describe('originPolicyFromEnv', () => {
  function policyOf(env: NodeJS.ProcessEnv) {
    const events: (InvalidOriginEvent | OriginsEvent)[] = [];
    const policy = originPolicyFromEnv(env, (event) => events.push(event));
    return { policy, events };
  }

  it('allows the listed origins and the Vercel hostnames over https', () => {
    const { policy, events } = policyOf({
      VERCEL: '1',
      SYNC_ALLOWED_ORIGINS: ' https://a.example , ,http://b.example:8080/',
      VERCEL_URL: 'nook-abc123-team.vercel.app',
      VERCEL_BRANCH_URL: ' nook-git-x-team.vercel.app ',
      VERCEL_PROJECT_PRODUCTION_URL: 'nook.example',
    });
    expect([...policy.allowed]).toEqual([
      'https://a.example',
      'http://b.example:8080',
      'https://nook-abc123-team.vercel.app',
      'https://nook-git-x-team.vercel.app',
      'https://nook.example',
    ]);
    expect(policy.allowLoopback).toBe(false);
    expect(events).toEqual([
      { event: 'sync_origins', allowed: [...policy.allowed], loopback: false },
    ]);
  });

  it('allows loopback hosts only off Vercel', () => {
    expect(policyOf({}).policy.allowLoopback).toBe(true);
    expect(policyOf({ VERCEL: '' }).policy.allowLoopback).toBe(true);
    expect(policyOf({ VERCEL: '1' }).policy.allowLoopback).toBe(false);
  });

  it('skips invalid entries, logging where and why but not the value, and keeps the rest', () => {
    const secretish = 'https://*.private-team.example';
    const { policy, events } = policyOf({
      VERCEL: '1',
      SYNC_ALLOWED_ORIGINS: `https://ok.example,${secretish},ftp://x,https://x.example/path`,
      VERCEL_URL: 'https://already-a-url.example',
      VERCEL_BRANCH_URL: 'a b',
    });
    expect([...policy.allowed]).toEqual(['https://ok.example']);
    expect(events.filter((event) => event.event === 'sync_origins_invalid')).toEqual([
      {
        event: 'sync_origins_invalid',
        variable: 'SYNC_ALLOWED_ORIGINS',
        index: 1,
        reason: 'wildcard',
      },
      {
        event: 'sync_origins_invalid',
        variable: 'SYNC_ALLOWED_ORIGINS',
        index: 2,
        reason: 'scheme',
      },
      {
        event: 'sync_origins_invalid',
        variable: 'SYNC_ALLOWED_ORIGINS',
        index: 3,
        reason: 'not_origin',
      },
      { event: 'sync_origins_invalid', variable: 'VERCEL_URL', index: 0, reason: 'not_origin' },
      {
        event: 'sync_origins_invalid',
        variable: 'VERCEL_BRANCH_URL',
        index: 0,
        reason: 'unparsable',
      },
    ]);
    expect(JSON.stringify(events)).not.toContain('private-team');
  });
});
