import { test } from '@playwright/test';
import { expectSyncingAtEveryViewport } from './syncingStatusBoard';

/** A download under way says Syncing (#242), at every size of the top bar. */

test('a board mid-download says Syncing in the Reconnecting colors at every viewport', async ({
  browser,
}) => {
  test.setTimeout(120_000);
  await expectSyncingAtEveryViewport(browser);
});
