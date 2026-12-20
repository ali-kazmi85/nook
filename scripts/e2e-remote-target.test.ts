import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const preview = 'https://nook-git-t-166-builder-preview-e2e-ali-kazmi-s-projects.vercel.app';
const health = `${preview}/api/health`;
const SECRET = 's3cret-bypass-value';

type Health = { ok: boolean; version: string; environment: string };
/** A reply of the fake target: a health body, a failed status, or a whole response. */
type Answer = Health | number | (() => Response);
type Sent = { url: string; headers: Record<string, string> };

/** The Playwright config the global setup is given (`FullConfig`, as `apps/web` resolves it). */
type SetupConfig = Parameters<(typeof import('../apps/web/e2e/remoteTarget'))['default']>[0];

let scratch: string | undefined;

/**
 * The preview e2e's global setup (`apps/web/e2e/remoteTarget.ts`) run against a fake
 * target: `answers` are its replies in order (the last one repeats). Returns the
 * setup's settled outcome (its teardown, undefined, or the error), the requests it made
 * and where its bypass cookie file goes.
 */
/**
 * Someone else acting on the cookie folder between the setup's steps: right after it
 * removes the folder, or right after it creates it (once each).
 */
type Interloper = { afterRm?: (dir: string) => void; afterMkdir?: (dir: string) => void };

async function runSetup(
  env: Record<string, string>,
  answers: Answer[],
  storageState?: unknown,
  interloper: Interloper = {},
) {
  vi.stubEnv('E2E_BASE_URL', preview);
  vi.stubEnv('NOOK_SMOKE', undefined);
  vi.stubEnv('VERCEL_AUTOMATION_BYPASS_SECRET', env.VERCEL_AUTOMATION_BYPASS_SECRET);
  vi.stubEnv('E2E_EXPECT_VERSION', env.E2E_EXPECT_VERSION);
  const requests: Sent[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((url: URL, init?: { headers?: Record<string, string> }) => {
      requests.push({ url: url.href, headers: init?.headers ?? {} });
      const answer = answers[Math.min(requests.length - 1, answers.length - 1)];
      if (typeof answer === 'function') return Promise.resolve(answer());
      return Promise.resolve(
        typeof answer === 'number' ? new Response('', { status: answer }) : Response.json(answer),
      );
    }),
  );
  scratch = mkdtempSync(join(tmpdir(), 'nook-remote-target-'));
  const statePath = join(scratch, 'results-bypass', 'state.json');
  const config = {
    projects: [{ use: { storageState: storageState ?? statePath } }],
  } as unknown as SetupConfig;
  vi.doMock('node:fs/promises', async (importOriginal) => {
    const actual = await importOriginal<typeof import('node:fs/promises')>();
    const once = { ...interloper };
    return {
      ...actual,
      rm: async (...args: Parameters<typeof actual.rm>) => {
        await actual.rm(...args);
        once.afterRm?.(String(args[0]));
        delete once.afterRm;
      },
      mkdir: async (...args: Parameters<typeof actual.mkdir>) => {
        const made = await actual.mkdir(...args);
        once.afterMkdir?.(String(args[0]));
        delete once.afterMkdir;
        return made;
      },
    };
  });
  vi.resetModules();
  const { default: checkRemoteTarget } = await import('../apps/web/e2e/remoteTarget');
  // Settles the promise either way, so a rejection before the assertion isn't unhandled.
  const outcome = checkRemoteTarget(config).then(
    (teardown) => teardown ?? 'resolved',
    (error: unknown) => error,
  );
  return { outcome, requests, statePath };
}

/** Vercel's reply to a request with the secret and `x-vercel-set-bypass-cookie`. */
const bypassReply =
  (status: number, ...cookies: string[]) =>
  () =>
    new Response('', {
      status,
      headers: cookies.map((c) => ['set-cookie', c] as [string, string]),
    });

const at = (version: string, environment = 'preview'): Health => ({
  ok: true,
  version,
  environment,
});

describe('preview e2e global setup (remoteTarget.ts)', () => {
  afterEach(() => {
    vi.doUnmock('node:fs/promises');
    if (scratch) rmSync(scratch, { recursive: true, force: true });
    scratch = undefined;
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('without E2E_EXPECT_VERSION, asks once and lets a preview through', async () => {
    const { outcome, requests } = await runSetup({}, [at('0000000')]);
    expect(await outcome).toBe('resolved');
    expect(requests.map((r) => r.url)).toEqual([health]);
  });

  it('waits until the target serves the expected commit before going on (#166)', async () => {
    vi.useFakeTimers();
    const { outcome, requests } = await runSetup({ E2E_EXPECT_VERSION: 'abcdef0123456789' }, [
      404,
      at('1111111'),
      at('abcdef0'),
    ]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await outcome).toBe('resolved');
    // Three polls until the version shows, then the environment check's own request.
    expect(requests.map((r) => r.url)).toEqual([health, health, health, health]);
  });

  it('stops the run if the expected commit never shows', async () => {
    vi.useFakeTimers();
    const { outcome, requests } = await runSetup({ E2E_EXPECT_VERSION: 'abcdef0' }, [
      at('1111111'),
    ]);
    await vi.advanceTimersByTimeAsync(200_000);
    expect(await outcome).toMatchObject({
      message: expect.stringMatching(
        /gave up waiting for version abcdef0; last saw version 1111111/,
      ),
    });
    expect(requests.length).toBeGreaterThan(1);
  });

  it('still refuses a target that is not a preview once the version matches', async () => {
    const { outcome } = await runSetup({ E2E_EXPECT_VERSION: 'abcdef0' }, [
      at('abcdef0', 'production'),
    ]);
    expect(await outcome).toMatchObject({
      message: expect.stringMatching(/reports environment "production"/),
    });
  });

  it('refuses an E2E_EXPECT_VERSION that is not a commit sha, before any request', async () => {
    vi.useFakeTimers();
    const { outcome, requests } = await runSetup({ E2E_EXPECT_VERSION: 'HEAD' }, [at('abcdef0')]);
    await vi.advanceTimersByTimeAsync(200_000);
    expect(await outcome).toMatchObject({ message: expect.stringMatching(/must be a commit sha/) });
    expect(requests).toEqual([]);
  });

  it('trades the secret for the bypass cookie, which only the contexts carry (#166)', async () => {
    const { outcome, requests, statePath } = await runSetup(
      { VERCEL_AUTOMATION_BYPASS_SECRET: SECRET },
      [at('abcdef0'), bypassReply(307, '_vercel_jwt=jwt.value=; Path=/; HttpOnly; Secure')],
    );
    const teardown = await outcome;
    expect(typeof teardown).toBe('function');
    expect(requests.map((r) => r.headers)).toEqual([
      { 'x-vercel-protection-bypass': SECRET },
      { 'x-vercel-protection-bypass': SECRET, 'x-vercel-set-bypass-cookie': 'true' },
    ]);
    const state = readFileSync(statePath, 'utf8');
    expect(JSON.parse(state)).toEqual({
      cookies: [
        {
          name: '_vercel_jwt',
          value: 'jwt.value=',
          domain: new URL(preview).hostname,
          path: '/',
          expires: -1,
          httpOnly: true,
          secure: true,
          sameSite: 'Lax',
        },
      ],
      origins: [],
    });
    expect(state).not.toContain(SECRET);
    expect(statSync(statePath).mode & 0o777).toBe(0o600);
    expect(statSync(join(statePath, '..')).mode & 0o777).toBe(0o700);
    await (teardown as () => Promise<void>)();
    expect(existsSync(join(statePath, '..'))).toBe(false);
  });

  it('carries no cookie for a preview without protection', async () => {
    const { outcome, statePath } = await runSetup({ VERCEL_AUTOMATION_BYPASS_SECRET: SECRET }, [
      at('abcdef0'),
      bypassReply(200),
    ]);
    expect(typeof (await outcome)).toBe('function');
    expect(JSON.parse(readFileSync(statePath, 'utf8'))).toEqual({ cookies: [], origins: [] });
  });

  it('stops the run, writing nothing, when the bypass is refused', async () => {
    const { outcome, statePath } = await runSetup({ VERCEL_AUTOMATION_BYPASS_SECRET: SECRET }, [
      at('abcdef0'),
      bypassReply(401),
    ]);
    const error = await outcome;
    expect(error).toMatchObject({ message: expect.stringMatching(/bypass answered HTTP 401/) });
    expect(String((error as Error).message)).not.toContain(SECRET);
    expect(existsSync(statePath)).toBe(false);
  });

  it('without a secret, asks for no cookie and writes no file', async () => {
    const { outcome, requests, statePath } = await runSetup({}, [at('abcdef0')]);
    expect(await outcome).toBe('resolved');
    expect(requests.map((r) => r.headers)).toEqual([{}]);
    expect(existsSync(statePath)).toBe(false);
  });

  it.each([
    undefined,
    '',
    '/',
    '/state.json',
    '/tmp/state.json',
    '/tmp/x/state.json',
    '..',
    '~/state.json',
    '/tmp/-bypass/state.json',
    '/tmp/a-bypass/other.json',
    '/tmp/a bypass/state.json',
    '/tmp/a-bypass/',
    '/tmp/a-bypass/x/state.json',
    { cookies: [] },
  ])(
    'refuses a cookie file anywhere but <folder>-bypass/state.json, before asking: %j',
    async (storageState) => {
      const { outcome, requests } = await runSetup(
        { VERCEL_AUTOMATION_BYPASS_SECRET: SECRET },
        [at('abcdef0'), bypassReply(307, '_vercel_jwt=abc')],
        storageState ?? 0,
      );
      expect(await outcome).toMatchObject({
        message: expect.stringMatching(/needs a storageState/),
      });
      expect(requests).toHaveLength(1);
    },
  );

  it('fails rather than use a cookie folder someone else creates after the removal', async () => {
    let planted = '';
    const { outcome, statePath } = await runSetup(
      { VERCEL_AUTOMATION_BYPASS_SECRET: SECRET },
      [at('abcdef0'), bypassReply(307, '_vercel_jwt=abc')],
      undefined,
      {
        afterRm: (dir) => {
          planted = dir;
          mkdirSync(dir, { mode: 0o777 });
        },
      },
    );
    expect(await outcome).toMatchObject({ code: 'EEXIST' });
    expect(planted).toBe(join(statePath, '..'));
    expect(existsSync(statePath)).toBe(false);
  });

  it('fails rather than write through a symlink planted in place of the file', async () => {
    let victim = '';
    const { outcome, statePath } = await runSetup(
      { VERCEL_AUTOMATION_BYPASS_SECRET: SECRET },
      [at('abcdef0'), bypassReply(307, '_vercel_jwt=abc')],
      undefined,
      {
        afterMkdir: (dir) => {
          victim = join(dir, '..', 'victim.txt');
          writeFileSync(victim, 'untouched');
          symlinkSync(victim, join(dir, 'state.json'));
        },
      },
    );
    expect(await outcome).toMatchObject({ code: 'EEXIST' });
    expect(lstatSync(statePath).isSymbolicLink()).toBe(true);
    expect(readFileSync(victim, 'utf8')).toBe('untouched');
  });
});
