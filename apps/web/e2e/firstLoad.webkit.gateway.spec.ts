import { test } from '@playwright/test';
import { hasLocalDb, NO_DB_REASON } from './database';
import { expectLiveFirstTime, joinSlowly, mb, pacedLink, seededBoard } from './firstLoadBoard';

/**
 * The #152 row QA found failing in both engines, in WebKit. Playwright can't throttle
 * WebKit through the DevTools protocol, so the board socket goes through a link paced
 * frame by frame at the row's speed (`pacedLink`): in one frame, the step 2 would
 * arrive after about 32 s, past the heartbeat's 25 s.
 */

test.skip(!hasLocalDb && !process.env.CI, NO_DB_REASON);

test('12 MB over a 3 Mbit/s link goes Live on the first socket, with no heartbeat timeout', async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const board = await seededBoard(mb(12));

  const { page, sockets } = await joinSlowly(browser, board.slug, 'Slow', (_page, context) =>
    pacedLink(context, 3),
  );

  await expectLiveFirstTime(page, sockets, mb(12), board);
  await page.context().close();
});
