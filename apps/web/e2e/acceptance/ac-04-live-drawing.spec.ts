import { expect, test } from '@playwright/test';
import { boardObjects as objects } from '../boardState';
import { canCreateBoards, NO_DB_REASON } from '../database';
import { avatarColors, board, hereList, joinLive, SAGE, stack } from '../participants';
import { smokeBaseUrl } from '../remote';
import { strokeFills } from '../penBoard';
import { acceptanceBoard, emptyReusedBoard } from './acceptanceBoard';

/**
 * AC-04: Live Drawing (PRD 9). One user draws on the canvas; other connected
 * participants see the drawing without refreshing.
 */

test.skip(!canCreateBoards && !process.env.CI, NO_DB_REASON);

test('AC-04: a stroke shows for others while it is drawn and once it lands, with no reload', async ({
  browser,
}) => {
  const slug = await acceptanceBoard('ac04');
  const alice = await joinLive(browser, slug, 'Alice');
  await emptyReusedBoard(alice);
  const bob = await joinLive(browser, slug, 'Bob');
  // Each sees the other; on a board of their own, only the other.
  await expect.poll(async () => (await hereList(alice)).names).toContain('Bob');
  await expect.poll(async () => (await hereList(bob)).names).toContain('Alice');
  if (!smokeBaseUrl) await expect(stack(alice)).toHaveAccessibleName(/^2 here: /);
  // The color Bob shows Alice in: sage, the first free one, on a board of their own.
  const aliceColor = (await avatarColors(bob)).Alice;
  if (!smokeBaseUrl) expect(aliceColor).toBe(SAGE);
  // Bob's page never loads again from here on.
  let reloads = 0;
  bob.on('load', () => reloads++);

  await alice.keyboard.press('p');
  const box = await board(alice).boundingBox();
  if (!box) throw new Error('board not visible');
  await alice.mouse.move(box.x + 300, box.y + 300);
  await alice.mouse.down();
  for (let i = 1; i <= 8; i++)
    await alice.mouse.move(box.x + 300 + i * 30, box.y + 300 + (i % 2) * 40);

  // Bob sees it in Alice's color, while it is not yet on the board.
  await expect.poll(async () => (await strokeFills(bob)).drafts).toEqual([aliceColor]);
  expect((await objects(bob)).filter((o) => o.type === 'stroke')).toEqual([]);

  // Once the pen lifts, the stroke is on Bob's board and drawn there.
  await alice.mouse.up();
  await expect.poll(async () => (await strokeFills(bob)).drafts).toBeNull();
  await expect.poll(async () => (await objects(bob)).map((o) => o.type)).toEqual(['stroke']);
  await expect.poll(async () => (await strokeFills(bob)).objects).toHaveLength(1);
  expect(reloads).toBe(0);
  await Promise.all([alice.context().close(), bob.context().close()]);
});
