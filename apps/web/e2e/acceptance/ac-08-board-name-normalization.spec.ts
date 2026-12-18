import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { canCreateBoards, NO_DB_REASON } from '../database';
import {
  addNote,
  enterByName,
  expectSameBoard,
  newVisitor,
  pill,
  stack,
  texts,
} from '../participants';

/**
 * AC-08: Board Name Normalization (PRD 9). Users enter the same name with different
 * capitalization or surrounding whitespace; both users join the same board.
 */

test.skip(!canCreateBoards && !process.env.CI, NO_DB_REASON);

test('AC-08: names differing in case and whitespace land both users on one board', async ({
  browser,
}) => {
  const id = randomUUID().slice(0, 8);
  const slug = `team-room-${id}`;
  const alice = await newVisitor(browser);
  const bob = await newVisitor(browser);
  await enterByName(alice, `Team Room ${id}`, 'Alice', slug);
  await enterByName(bob, `  team   ROOM ${id.toUpperCase()}  `, 'Bob', slug);

  // One board: the same title, each other in the participant list, and the same canvas.
  for (const page of [alice, bob]) {
    await expect(pill(page)).toHaveText('Live');
    await expect(page.getByRole('banner').getByRole('heading', { level: 1 })).toHaveText(
      `Team Room ${id}`,
    );
    await expect(stack(page)).toHaveAccessibleName(/^2 here: /);
  }
  await addNote(bob, 400, 300, 'one board');
  await expect.poll(() => texts(alice)).toEqual(['one board']);
  await expectSameBoard(alice, bob);
  await Promise.all([alice.context().close(), bob.context().close()]);
});
