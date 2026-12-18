import { expect, test } from '@playwright/test';
import { canCreateBoards, createBoard, NO_DB_REASON } from '../database';
import { addNote, expectSameBoard, joinBoard, pill, texts } from '../participants';

/**
 * AC-03: Concurrent Editing (PRD 9). Two users create different objects
 * simultaneously; both objects appear on both clients; neither modification is lost.
 */

test.skip(!canCreateBoards && !process.env.CI, NO_DB_REASON);

test('AC-03: notes created at the same time both survive, for both', async ({ browser }) => {
  const slug = await createBoard();
  const [alice, bob] = await Promise.all([joinBoard(browser, slug), joinBoard(browser, slug)]);
  await Promise.all([expect(pill(alice)).toHaveText('Live'), expect(pill(bob)).toHaveText('Live')]);

  await Promise.all([addNote(alice, 300, 300, 'from alice'), addNote(bob, 700, 300, 'from bob')]);

  for (const page of [alice, bob]) {
    await expect.poll(() => texts(page)).toEqual(['from alice', 'from bob']);
  }
  await expectSameBoard(bob, alice);
  await Promise.all([alice.context().close(), bob.context().close()]);
});
