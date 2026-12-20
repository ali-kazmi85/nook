import { describe, expect, it } from 'vitest';
import { BOARD_NAME_MAX_LENGTH, normalizeBoardName } from '../packages/shared/src/index';
import {
  browserBypassHeaders,
  bypassCookie,
  checkTargetEnvironment,
  e2eTarget,
  expectedVersion,
  PRODUCTION_URL,
  previewBranchUrl,
  requestBypassHeaders,
  SMOKE_CRITERIA,
  smokeBoardSuffix,
  smokeSlug,
  smokeSuffixMax,
  smokeTarget,
  waitForVersion,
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

describe('preview URL of a factory branch (#166)', () => {
  const team = 'ali-kazmi-s-projects';

  it.each([
    // Branch aliases Vercel posted for this repo's PRs.
    ['t/205-load-flakes', `https://nook-git-t-205-load-flakes-${team}.vercel.app`],
    ['t/279-qa-drops-full-e2e', `https://nook-git-t-279-qa-drops-full-e2e-${team}.vercel.app`],
    // 63 characters exactly: the longest label Vercel kept as it is (#296).
    [
      't/215-pending-struct-bogus-client',
      `https://nook-git-t-215-pending-struct-bogus-client-${team}.vercel.app`,
    ],
    ['t/1-a', `https://nook-git-t-1-a-${team}.vercel.app`],
    // `main` inside a task branch's name is not the production branch.
    ['t/9-main', `https://nook-git-t-9-main-${team}.vercel.app`],
  ])('is the branch alias for %s', (branch, url) => {
    const target = previewBranchUrl(branch);
    expect(target.origin).toBe(url);
    expect(e2eTarget(target.href).origin).toBe(url);
  });

  it.each([
    // Vercel shortened these to `…-check-merged-state-b-b6860e-…` and `…-l-379c15-…` (#217, #290).
    't/145-check-merged-state-before-compaction',
    't/261-keyboard-listeners-layout-effect',
    // One character past the longest it keeps.
    't/215-pending-struct-bogus-clients',
  ])('refuses %s, whose alias Vercel shortens with a hash', (branch) => {
    expect(() => previewBranchUrl(branch)).toThrow(/over 33 with a hash/);
  });

  it.each([
    '',
    ' ',
    'main',
    'origin/main',
    't/166',
    't/-x',
    't/x-y',
    't/1-',
    't/1--a',
    't/1-a-',
    't/1-A',
    't/1-a_b',
    't/1-a.b',
    't/1-a/b',
    'T/1-a',
    ' t/1-a',
    't/1-a ',
    't/1-a\n',
    't/1-a\r\n',
    't/1-a\nmain',
    't/1-é',
    't/1-a b',
    '../t/1-a',
    't/../1-a',
    '/t/1-a',
    '~/t/1-a',
    't/1-$(id)',
    't/1-`id`',
    't/1-a;rm',
    "t/1-'a'",
    't/1-"a"',
    'refs/heads/t/1-a',
    'https://nook-git-t-1-a-ali-kazmi-s-projects.vercel.app',
  ])('refuses anything but a factory branch name: %j', (branch) => {
    expect(() => previewBranchUrl(branch)).toThrow(/must be a factory branch name/);
  });
});

describe('the version a run waits for (E2E_EXPECT_VERSION, #166)', () => {
  it.each([undefined, ''])('is none when unset or empty: %j', (sha) => {
    expect(expectedVersion(sha)).toBeUndefined();
  });

  it.each([
    ['485b673', '485b673'],
    ['485b6730c1', '485b673'],
    ['485b673000000000000000000000000000000000', '485b673'],
  ])('is the first 7 characters of a commit sha: %s', (sha, version) => {
    expect(expectedVersion(sha)).toBe(version);
  });

  it.each([
    '485b67',
    '485b6730000000000000000000000000000000000',
    '485B673',
    '485b67g',
    ' 485b673',
    '485b673 ',
    '485b673\n',
    'HEAD',
    'main',
    '$(git rev-parse HEAD)',
    '485b673;id',
  ])('refuses anything but a commit sha: %j', (sha) => {
    expect(() => expectedVersion(sha)).toThrow(/must be a commit sha/);
  });
});

describe('the bypass cookie a preview run carries instead of the secret (#166)', () => {
  const target = new URL('https://nook-git-t-1-a-ali-kazmi-s-projects.vercel.app');

  it.each([
    [307, ['_vercel_jwt=abc; Path=/; HttpOnly; Secure; SameSite=None'], 'abc'],
    [307, ['_vercel_jwt=a.b.c=='], 'a.b.c=='],
    [307, ['other=1; Path=/', '_vercel_jwt=abc; Path=/'], 'abc'],
    [307, [' _vercel_jwt=abc ;Path=/'], 'abc'],
    [302, ['_vercel_jwt="abc"'], '"abc"'],
    [200, ['_vercel_jwt=abc'], 'abc'],
  ])('takes the cookie from HTTP %i %j', (status, cookies, value) => {
    expect(bypassCookie(target, status, cookies)).toEqual({
      name: '_vercel_jwt',
      value,
      domain: target.hostname,
      path: '/',
      expires: -1,
      httpOnly: true,
      secure: true,
      sameSite: 'Lax',
    });
  });

  it('marks it secure only on https', () => {
    const local = new URL('http://localhost:4173');
    expect(bypassCookie(local, 307, ['_vercel_jwt=abc'])).toMatchObject({
      domain: 'localhost',
      secure: false,
    });
  });

  it.each([
    [200, []],
    [204, ['other=1']],
    [200, ['x_vercel_jwt=abc', '_vercel_jwt2=abc', 'path=_vercel_jwt=abc']],
  ])('carries nothing from an unprotected HTTP %i %j', (status, cookies) => {
    let cookie: unknown;
    expect(() => {
      cookie = bypassCookie(target, status, cookies);
    }).not.toThrow();
    expect(cookie).toBeNull();
  });

  it.each([
    [401, []],
    [403, ['_vercel_jwt=abc']],
    [500, ['_vercel_jwt=abc']],
    [307, []],
    [307, ['other=1']],
    [307, ['_vercel_jwt=']],
    [307, ['_vercel_jwt=; Path=/']],
    [200, ['_vercel_jwt=']],
    [307, ['_vercel_jwt=a', '_vercel_jwt=b']],
    [200, ['_vercel_jwt=a', '_vercel_jwt=a']],
  ])('stops the run on HTTP %i %j', (status, cookies) => {
    expect(() => bypassCookie(target, status, cookies)).toThrow(/bypass answered HTTP/);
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

describe('smoke board suffix (SMOKE_BOARD_SUFFIX)', () => {
  const production = new URL('https://nook-dun-five.vercel.app');
  const local = new URL('http://localhost:4174');
  const secret = 'k3j9x2m8q7w4z1p6';
  const MAX = BOARD_NAME_MAX_LENGTH;
  const suffix = (n: number) => 'a1'.repeat(n).slice(0, n);
  const accepts = (s: string) => smokeBoardSuffix(production, s, MAX);

  it('uses the secret for any target', () => {
    expect(smokeBoardSuffix(production, secret, MAX)).toBe(secret);
    expect(smokeBoardSuffix(local, secret, MAX)).toBe(secret);
  });

  it('falls back to a fixed suffix only on this machine', () => {
    expect(smokeBoardSuffix(local, undefined, MAX)).toBe('local');
    expect(smokeBoardSuffix(new URL('http://127.0.0.1:4173'), '', MAX)).toBe('local');
    expect(() => smokeBoardSuffix(production, undefined, MAX)).toThrow(
      /SMOKE_BOARD_SUFFIX is required/,
    );
    expect(() => smokeBoardSuffix(production, '', MAX)).toThrow(/SMOKE_BOARD_SUFFIX is required/);
  });

  it('allows up to what keeps every smoke board name within the name limit (49 today)', () => {
    expect(smokeSuffixMax(MAX)).toBe(MAX - 'smoke-ac0N-'.length);
    expect(smokeSuffixMax(60)).toBe(49);
  });

  it.each([16, 32, 49])('accepts %i characters, and every board name stays valid as is', (n) => {
    const s = suffix(n);
    expect(accepts(s)).toBe(s);
    for (const criterion of SMOKE_CRITERIA) {
      const slug = smokeSlug(criterion, s);
      expect(normalizeBoardName(slug)).toEqual({ ok: true, slug });
    }
  });

  it.each([
    ['15 characters', suffix(15)],
    ['50 characters', suffix(50)],
    ['64 characters (openssl rand -hex 32)', suffix(64)],
    ['uppercase', 'UPPERCASE0123456789'],
    ['a dash', 'has-a-dash-0123456'],
  ])('refuses %s with a clear setup error that never repeats it', (_, s) => {
    let message = '';
    try {
      accepts(s);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toBe(
      'SMOKE_BOARD_SUFFIX must be 16–49 lowercase letters or digits (e.g. from `openssl rand -hex 16`)',
    );
    expect(message).not.toContain(s);
  });
});

describe('waiting for the deploy under test (/api/health)', () => {
  const healthy = (version: string) => Response.json({ ok: true, version, environment: 'x' });
  /** A fake clock: `sleep` moves it on, so no test waits for real. */
  function clock() {
    let t = 0;
    return { now: () => t, sleep: async (ms: number) => void (t += ms) };
  }
  const options = { timeoutMs: 30_000, pollMs: 10_000 };

  it('retries a 503 until the target answers with the version', async () => {
    const answers = [new Response('', { status: 503 }), healthy('abc1234')];
    const fetchHealth = async () => answers.shift() ?? healthy('abc1234');
    await expect(
      waitForVersion({ ...options, ...clock(), fetchHealth, expected: 'abc1234' }),
    ).resolves.toBe('abc1234');
    expect(answers).toEqual([]);
  });

  it('retries a network error, also with no version expected', async () => {
    let calls = 0;
    const fetchHealth = async () => {
      calls += 1;
      if (calls === 1) throw new TypeError('fetch failed');
      return healthy('dev');
    };
    await expect(waitForVersion({ ...options, ...clock(), fetchHealth })).resolves.toBe('dev');
    expect(calls).toBe(2);
  });

  it('waits out an older version, then gives up naming what it last saw', async () => {
    let calls = 0;
    const fetchHealth = async () => {
      calls += 1;
      return calls < 3 ? healthy('old0000') : new Response('', { status: 502 });
    };
    await expect(
      waitForVersion({ ...options, ...clock(), fetchHealth, expected: 'new1111' }),
    ).rejects.toThrow('gave up waiting for version new1111; last saw HTTP 502');
    expect(calls).toBe(4);
  });

  it('gives up on a target that never answers, naming the error', async () => {
    const fetchHealth = async () => {
      throw new TypeError('fetch failed');
    };
    await expect(waitForVersion({ ...options, ...clock(), fetchHealth })).rejects.toThrow(
      'gave up waiting for a healthy /api/health; last saw a network error (fetch failed)',
    );
  });
});
