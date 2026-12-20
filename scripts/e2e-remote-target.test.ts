import { afterEach, describe, expect, it, vi } from 'vitest';

const preview = 'https://nook-git-t-166-builder-preview-e2e-ali-kazmi-s-projects.vercel.app';
const health = `${preview}/api/health`;

type Health = { ok: boolean; version: string; environment: string };

/**
 * The preview e2e's global setup (`apps/web/e2e/remoteTarget.ts`) run against a fake
 * target: `answers` are its `/api/health` replies in order (the last one repeats), a
 * number for a failed status. Returns the setup's promise and the requests it made.
 */
async function runSetup(env: Record<string, string>, answers: (Health | number)[]) {
  vi.stubEnv('E2E_BASE_URL', preview);
  vi.stubEnv('NOOK_SMOKE', undefined);
  vi.stubEnv('VERCEL_AUTOMATION_BYPASS_SECRET', undefined);
  vi.stubEnv('E2E_EXPECT_VERSION', env.E2E_EXPECT_VERSION);
  const requests: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((url: URL) => {
      requests.push(url.href);
      const answer = answers[Math.min(requests.length - 1, answers.length - 1)];
      return Promise.resolve(
        typeof answer === 'number' ? new Response('', { status: answer }) : Response.json(answer),
      );
    }),
  );
  vi.resetModules();
  const { default: checkRemoteTarget } = await import('../apps/web/e2e/remoteTarget');
  const done = checkRemoteTarget();
  // Settles the promise either way, so a rejection before the assertion isn't unhandled.
  const outcome = done.then(
    () => 'resolved',
    (error: unknown) => error,
  );
  return { outcome, requests };
}

const at = (version: string, environment = 'preview'): Health => ({
  ok: true,
  version,
  environment,
});

describe('preview e2e global setup (remoteTarget.ts)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('without E2E_EXPECT_VERSION, asks once and lets a preview through', async () => {
    const { outcome, requests } = await runSetup({}, [at('0000000')]);
    expect(await outcome).toBe('resolved');
    expect(requests).toEqual([health]);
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
    expect(requests).toEqual([health, health, health, health]);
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
});
