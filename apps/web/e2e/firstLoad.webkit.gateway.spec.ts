import { SyncCloseCode } from '@nook/shared';
import { expect, test } from '@playwright/test';
import { hasLocalDb, NO_DB_REASON } from './database';
import {
  expectLiveFirstTime,
  expectSyncingUntilLive,
  joinSlowly,
  mb,
  metaAtLive,
  NOTES,
  pacedLink,
  seededBoard,
  statusLog,
} from './firstLoadBoard';
import { pill } from './participants';

/**
 * The #152 row QA found failing in both engines, in WebKit. Playwright can't throttle
 * WebKit through the DevTools protocol, so the board socket goes through a link paced
 * frame by frame at the row's speed (`pacedLink`): in one frame, the step 2 would
 * arrive after about 32 s, past the heartbeat's 25 s. While pieces arrive the top bar
 * says Syncing, not Reconnecting, and a stalled download still shows (#242).
 */

test.skip(!hasLocalDb && !process.env.CI, NO_DB_REASON);
// One test at a time: the gateway allows 16 open sockets per IP, and each test needs its link.
test.describe.configure({ mode: 'default' });

test('12 MB over a 3 Mbit/s link says Syncing, then goes Live on the first socket, with no heartbeat timeout', async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const board = await seededBoard(mb(12));

  const { page, sockets } = await joinSlowly(
    browser,
    board.slug,
    'Slow',
    async (_page, context) => {
      await pacedLink(context, 3);
    },
  );

  await expect(pill(page)).toHaveText('Syncing', { timeout: 20_000 });
  await expectLiveFirstTime(page, sockets, mb(12), board);
  await expectSyncingUntilLive(page);
  await page.context().close();
});

test('a download that stalls mid-step 2 says Syncing, then Reconnecting once given up on (4408), and loads once the link is back', async ({
  browser,
}) => {
  test.setTimeout(150_000);
  const { slug, metaEntries: seeded } = await seededBoard(mb(4));
  let stall: (stalled: boolean) => void = () => undefined;
  const { page, sockets } = await joinSlowly(browser, slug, 'Stalled', async (_page, context) => {
    stall = await pacedLink(context, 2);
  });

  await expect.poll(() => sockets.bytes, { timeout: 30_000 }).toBeGreaterThan(mb(1));
  await expect(pill(page)).toHaveText('Syncing');
  stall(true);
  await expect
    .poll(() => sockets.clientCloses(), { timeout: 60_000 })
    .toContain(SyncCloseCode.deadSocket);
  await expect(pill(page)).toHaveText(/^(Reconnecting|Offline)$/);
  const stalled = await statusLog(page);
  expect(stalled).toContain('syncing');
  expect(stalled).not.toContain('live');
  expect(['reconnecting', 'offline']).toContain(stalled.at(-1));

  stall(false);
  await expect(pill(page)).toHaveText('Live', { timeout: 60_000 });
  expect(sockets.opened).toBeGreaterThanOrEqual(2);
  expect(await metaAtLive(page)).toEqual([seeded]);
  expect(
    await page.evaluate(
      () =>
        (window as unknown as { __nookTest: { objects(): { type: string }[] } }).__nookTest
          .objects()
          .filter((o) => o.type === 'sticky').length,
    ),
  ).toBe(NOTES);
  await page.context().close();
});
