import { test } from '@playwright/test';
import { acquire, holderFor, release } from '../../../scripts/process-lock.mjs';

/**
 * One perf spec at a time on this machine (#163). Lanes, and each lane's QA, run local e2e
 * side by side, and frame-rate tests measure CPU, so two at once would fail each other.
 */
export const PERF_LOCK = '/tmp/nook-e2e-perf.lock';
/** How long to wait for another run's perf spec, which takes a minute or two. */
const WAIT_MS = 20 * 60_000;

/**
 * Holds the perf lock around every test in the calling spec file: its test worker takes it
 * before the first test, waiting while another run holds it, and gives it back after the
 * last. The worker is the holder, so a worker that dies leaves a lock the next run takes
 * over, and no project selection (`--no-deps` included) runs a perf spec without it.
 */
export function usePerfLock(): void {
  test.beforeAll(async () => {
    test.setTimeout(WAIT_MS + 60_000);
    await acquire(PERF_LOCK, holderFor(process.pid), {
      name: 'perf lock',
      timeoutMs: WAIT_MS,
      onWait: ({ pid, cwd }) =>
        console.log(`Waiting for the perf lock (${PERF_LOCK}), held by PID ${pid} in ${cwd}`),
    });
  });
  test.afterAll(() => {
    release(PERF_LOCK, holderFor(process.pid));
  });
}
