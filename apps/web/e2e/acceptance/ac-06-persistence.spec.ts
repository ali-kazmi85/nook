import { expect, test } from '@playwright/test';
import { boardObjects as objects, boardPersisted as persisted } from '../boardState';
import { createBoard, hasLocalDb, NO_DB_REASON, storedObjects } from '../database';
import {
  addNote,
  board,
  enterByName,
  expectSameBoard,
  joinLive,
  newVisitor,
  texts,
} from '../participants';

/**
 * AC-06: Persistence (PRD 9). A user creates and modifies a board; all participants
 * leave; a new user subsequently joins using the same name; the previously saved
 * board content is restored.
 */

test.skip(!hasLocalDb && !process.env.CI, NO_DB_REASON);

test('AC-06: after everyone leaves, a new user joining by name gets the saved board back', async ({
  browser,
}) => {
  const slug = await createBoard();
  const alice = await joinLive(browser, slug, 'Alice');
  const bob = await joinLive(browser, slug, 'Bob');

  // Create, then modify: edit one note's text, move it, and delete another note.
  await addNote(alice, 300, 300, 'first draft');
  await addNote(alice, 700, 300, 'scrap this');
  await expect.poll(() => texts(bob)).toEqual(['first draft', 'scrap this']);
  const box = await board(alice).boundingBox();
  if (!box) throw new Error('board not visible');
  /** The note with `text`, and where its centre is on screen. */
  const find = async (text: string) => {
    const note = (await objects(alice)).find((o) => 'text' in o && o.text === text);
    if (note?.type !== 'sticky') throw new Error(`no note "${text}"`);
    return { note, x: box.x + note.x + note.w / 2, y: box.y + note.y + note.h / 2 };
  };
  const draft = await find('first draft');
  await alice.mouse.dblclick(draft.x, draft.y);
  const editor = alice.getByRole('textbox', { name: 'Note text' });
  await expect(editor).toBeFocused();
  await editor.press('End');
  await editor.pressSequentially(', final');
  await alice.keyboard.press('Escape');
  await alice.mouse.move(draft.x, draft.y);
  await alice.mouse.down();
  await alice.mouse.move(draft.x + 120, draft.y + 160, { steps: 8 });
  await alice.mouse.up();
  const scrap = await find('scrap this');
  await alice.mouse.click(scrap.x, scrap.y);
  await alice.keyboard.press('Delete');

  await expect.poll(() => texts(bob)).toEqual(['first draft, final']);
  await expectSameBoard(bob, alice);
  const saved = await objects(alice);
  expect(saved).toMatchObject([
    { text: 'first draft, final', x: draft.note.x + 120, y: draft.note.y + 160 },
  ]);

  // Everyone leaves. The server holds the board as they left it.
  await persisted(alice);
  await Promise.all([alice.context().close(), bob.context().close()]);
  await expect.poll(() => storedObjects(slug)).toEqual(saved);

  // A new user, with nothing cached, enters the same name and gets it all back.
  const carol = await newVisitor(browser);
  await enterByName(carol, slug, 'Carol', slug);
  await expect.poll(() => objects(carol)).toEqual(saved);
  await carol.context().close();
});
