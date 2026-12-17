import { expect, test, type Browser } from '@playwright/test';
import { createBoard, hasLocalDb, NO_DB_REASON } from './database';
import {
  board,
  card,
  emptyState,
  emptyStateSeen,
  objects,
  railButton,
  watchEmptyState,
} from './emptyBoardPage';

/**
 * The empty board (#18) against the real gateway: it goes away for everyone when
 * anyone adds the first object. Each participant is its own browser context.
 */

test.skip(!hasLocalDb && !process.env.CI, NO_DB_REASON);
// One test at a time: the gateway caps open sockets per IP.
test.describe.configure({ mode: 'default' });

const pill = (page: Awaited<ReturnType<typeof joinBoard>>) =>
  page.getByRole('banner').getByRole('status');

async function joinBoard(browser: Browser, slug: string, name: string) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  await page.addInitScript((n) => sessionStorage.setItem('nook:display-name', n), name);
  await watchEmptyState(page);
  await page.goto(`/b/${slug}`);
  await expect(pill(page)).toHaveText('Live');
  return page;
}

test('the first object anyone adds hides the empty state for everyone', async ({ browser }) => {
  const slug = await createBoard();
  const alice = await joinBoard(browser, slug, 'Alice');
  const bob = await joinBoard(browser, slug, 'Bob');
  await expect(emptyState(alice)).toBeVisible();
  await expect(emptyState(bob)).toBeVisible();

  await card(bob, 'Sticky note').click();
  await expect(railButton(bob, 'Sticky note')).toHaveAttribute('aria-pressed', 'true');
  const area = await board(bob).boundingBox();
  if (!area) throw new Error('board not visible');
  await bob.mouse.click(area.x + 300, area.y + 150);

  await expect(emptyState(bob)).toHaveCount(0);
  await expect.poll(() => objects(alice)).toHaveLength(1);
  await expect(emptyState(alice)).toHaveCount(0);

  // Someone arriving now finds a board with something on it: no empty state, not even
  // for a moment while the board loads.
  const carol = await joinBoard(browser, slug, 'Carol');
  await expect.poll(() => objects(carol)).toHaveLength(1);
  expect(await emptyStateSeen(carol)).toBe(false);
  await Promise.all([alice, bob, carol].map((page) => page.context().close()));
});
