import { expect, test } from '@playwright/test';
import { canCreateBoards, NO_DB_REASON } from '../database';
import {
  addNote,
  enterByName,
  expectSameBoard,
  joinBoard,
  newVisitor,
  pill,
  texts,
} from '../participants';
import { acceptanceBoard, emptyReusedBoard, nextBoardsAnswer } from './acceptanceBoard';

/**
 * AC-02: Joining an Existing Board (PRD 9). A second user enters the same board name;
 * Nook joins the existing board; both users see the same canvas.
 */

test.skip(!canCreateBoards && !process.env.CI, NO_DB_REASON);

test('AC-02: a second user entering the same name joins the board and sees the same canvas', async ({
  browser,
}) => {
  const slug = await acceptanceBoard('ac02');
  const alice = await joinBoard(browser, slug, { name: 'Alice' });
  await emptyReusedBoard(alice);
  await expect(pill(alice)).toHaveText('Live');
  await addNote(alice, 400, 300, 'hello from alice');

  const bob = await newVisitor(browser);
  const answer = nextBoardsAnswer(bob);
  await enterByName(bob, slug, 'Bob', slug);
  // Joined, not created: the board Alice is on.
  const response = await answer;
  expect(response.status()).toBe(200);
  expect(await response.json()).toMatchObject({ slug, created: false });

  await expect(pill(bob)).toHaveText('Live');
  await expect.poll(() => texts(bob)).toEqual(['hello from alice']);
  await expectSameBoard(bob, alice);
  await Promise.all([alice.context().close(), bob.context().close()]);
});
