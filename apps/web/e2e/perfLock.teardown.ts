import { test } from '@playwright/test';
import { PERF_LOCK, holderFor, release } from '../../../scripts/perf-lock.mjs';

// Gives back the lock perfLock.setup.ts took, once the perf project is done (#163).
test('give the perf lock back', () => {
  release(PERF_LOCK, holderFor());
});
