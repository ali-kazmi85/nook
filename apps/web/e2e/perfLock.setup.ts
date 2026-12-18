import { test } from '@playwright/test';
import { PERF_LOCK, acquire, holderFor } from '../../../scripts/perf-lock.mjs';

/** How long to wait for another run's perf project, which takes a minute or two. */
const WAIT_MS = 20 * 60_000;

// One perf project at a time on this machine (#163): this setup takes the lock before the
// perf project runs, and perfLock.teardown.ts gives it back after.
test('take the perf lock', async () => {
  test.setTimeout(WAIT_MS + 60_000);
  await acquire(PERF_LOCK, holderFor(), {
    timeoutMs: WAIT_MS,
    onWait: ({ pid, cwd }) =>
      console.log(`Waiting for the perf lock (${PERF_LOCK}), held by PID ${pid} in ${cwd}`),
  });
});
