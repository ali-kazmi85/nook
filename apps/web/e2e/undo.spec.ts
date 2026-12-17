import { expect, test, type Page } from '@playwright/test';
import { drawZigzag, strokes } from './penBoard';
import {
  click,
  drag,
  note,
  objectById,
  objects,
  onBoard,
  openBoard,
  seed,
  selection,
} from './selectionBoard';
import {
  expectRailDisabled,
  expectUndoMoveAndResize,
  expectUndoPastAbandonedText,
  noteEditor,
  railButton,
  redoKey,
  stickies,
  undoKey,
} from './undoBoard';

/** Undo and redo, per participant (#17). */

test('undo and redo start disabled; seeded objects are not this participant’s to undo', async ({
  page,
}) => {
  await openBoard(page, 'undo');
  await seed(page, [note(200, 150)]);
  await expectRailDisabled(page, { undo: true, redo: true });
  await page.keyboard.press(undoKey);
  expect(await objects(page)).toHaveLength(1);
  // A disabled button does nothing when clicked either (force: Playwright waits for enabled).
  await railButton(page, 'Undo').click({ force: true });
  expect(await objects(page)).toHaveLength(1);
});

test('the rail undoes and redoes a note created with the sticky tool', async ({ page }) => {
  await openBoard(page, 'undo');
  await railButton(page, 'Sticky note').click();
  // Above the empty board's buttons (#18), which keep their clicks.
  await click(page, 400, 200);
  await expect(noteEditor(page)).toBeFocused();
  await page.keyboard.press('Escape');
  await expect.poll(() => stickies(page)).toHaveLength(1);
  await expectRailDisabled(page, { undo: false, redo: true });

  await railButton(page, 'Undo').click();
  await expect.poll(() => stickies(page)).toEqual([]);
  await expectRailDisabled(page, { undo: true, redo: false });

  await railButton(page, 'Redo').click();
  await expect.poll(() => stickies(page)).toHaveLength(1);
  await expectRailDisabled(page, { undo: false, redo: true });
});

test('⌘Z undoes a whole move, even one that paused mid-drag, and reselects it', async ({
  page,
}) => {
  await openBoard(page, 'undo');
  const [id = ''] = await seed(page, [note(200, 150)]);
  const start = await onBoard(page, 300, 250);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x + 50, start.y + 20, { steps: 4 });
  // Longer than the 500 ms capture timeout: the drag must still be one step.
  await page.waitForTimeout(700);
  await page.mouse.move(start.x + 100, start.y + 50, { steps: 4 });
  await page.mouse.up();
  await expect.poll(() => objectById(page, id)).toMatchObject({ x: 300, y: 200 });

  await click(page, 700, 600);
  expect(await selection(page)).toEqual([]);
  await page.keyboard.press(undoKey);
  await expect.poll(() => objectById(page, id)).toMatchObject({ x: 200, y: 150 });
  await expect.poll(() => selection(page)).toEqual([id]);

  await page.keyboard.press(redoKey);
  await expect.poll(() => objectById(page, id)).toMatchObject({ x: 300, y: 200 });
  await expectRailDisabled(page, { undo: false, redo: true });
});

test('a resize undoes as its own step after a move', async ({ page }) => {
  await expectUndoMoveAndResize(page);
});

test('a resize that pauses mid-drag is still one step', async ({ page }) => {
  await openBoard(page, 'undo');
  const [id = ''] = await seed(page, [note(200, 150)]);
  await click(page, 300, 250);
  // The bottom-right handle sits on the note's corner at (400, 350).
  const corner = await onBoard(page, 400, 350);
  await page.mouse.move(corner.x, corner.y);
  await page.mouse.down();
  await page.mouse.move(corner.x + 30, corner.y + 20, { steps: 4 });
  await page.waitForTimeout(700);
  await page.mouse.move(corner.x + 60, corner.y + 40, { steps: 4 });
  await page.mouse.up();
  await expect.poll(async () => (await objectById(page, id)).x).toBeCloseTo(200, 6);
  await expect
    .poll(async () => {
      const resized = await objectById(page, id);
      return resized.type === 'sticky' ? Math.round(resized.w) : 0;
    })
    .toBe(260);

  await page.keyboard.press(undoKey);
  await expect.poll(() => objectById(page, id)).toMatchObject({ x: 200, y: 150, w: 200, h: 200 });
});

test('the rail’s Undo, clicked while an empty text box is open, skips past it', async ({
  page,
}) => {
  await expectUndoPastAbandonedText(page);
});

test('undo and redo a color change, with ⌘Z and ⌘Y', async ({ page }) => {
  await openBoard(page, 'undo');
  const [id = ''] = await seed(page, [note(200, 150)]);
  await click(page, 300, 250);
  await page
    .getByRole('toolbar', { name: 'Selection' })
    .getByRole('button', { name: 'Peach' })
    .click();
  await expect.poll(() => objectById(page, id)).toMatchObject({ color: 'peach' });

  await page.keyboard.press(undoKey);
  await expect.poll(() => objectById(page, id)).toMatchObject({ color: 'butter' });
  await page.keyboard.press('ControlOrMeta+y');
  await expect.poll(() => objectById(page, id)).toMatchObject({ color: 'peach' });
});

test('undo brings back a deleted note, selected; redo deletes it again', async ({ page }) => {
  await openBoard(page, 'undo');
  const [id = '', other = ''] = await seed(page, [note(200, 150), note(600, 150)]);
  await click(page, 300, 250);
  await page.keyboard.press('Delete');
  await expect.poll(async () => (await objects(page)).map((object) => object.id)).toEqual([other]);

  await page.keyboard.press(undoKey);
  await expect.poll(() => objectById(page, id)).toMatchObject({ x: 200, y: 150 });
  await expect.poll(() => selection(page)).toEqual([id]);

  await page.keyboard.press(redoKey);
  await expect.poll(async () => (await objects(page)).map((object) => object.id)).toEqual([other]);
  await expect.poll(() => selection(page)).toEqual([]);
});

test('undo restores an erased stroke, then removes the drawn one', async ({ page }) => {
  await openBoard(page, 'undo');
  await page.keyboard.press('p');
  await drawZigzag(page, 200, 200);
  await expect.poll(() => strokes(page)).toHaveLength(1);
  const [drawn] = await strokes(page);

  await page.keyboard.press('e');
  await drag(page, [230, 150], [350, 300]);
  await expect.poll(() => strokes(page)).toEqual([]);

  await page.keyboard.press(undoKey);
  await expect.poll(() => strokes(page)).toEqual([drawn]);
  await page.keyboard.press(undoKey);
  await expect.poll(() => strokes(page)).toEqual([]);
  await expectRailDisabled(page, { undo: true, redo: false });

  await page.keyboard.press(redoKey);
  await page.keyboard.press(redoKey);
  await expect.poll(() => strokes(page)).toEqual([]);
  await page.keyboard.press(undoKey);
  await expect.poll(() => strokes(page)).toEqual([drawn]);
});

test('an abandoned text click leaves nothing to undo: undo goes to the step before', async ({
  page,
}) => {
  await openBoard(page, 'undo');
  await page.keyboard.press('t');
  await click(page, 200, 200);
  await expect(page.getByRole('textbox', { name: 'Text', exact: true })).toBeFocused();
  await click(page, 200, 600);
  await expect.poll(() => objects(page)).toEqual([]);
  await expectRailDisabled(page, { undo: true, redo: true });

  await railButton(page, 'Sticky note').click();
  await click(page, 600, 400);
  await page.keyboard.press('Escape');
  await expect.poll(() => stickies(page)).toHaveLength(1);

  await page.keyboard.press('t');
  await click(page, 200, 200);
  await expect(page.getByRole('textbox', { name: 'Text', exact: true })).toBeFocused();
  await click(page, 200, 600);
  await expect.poll(() => objects(page)).toHaveLength(1);

  // The next undo removes the note; no invisible empty text box comes back.
  await page.keyboard.press(undoKey);
  await expect.poll(() => objects(page)).toEqual([]);
  await expectRailDisabled(page, { undo: true, redo: false });
});

test('⌘Z inside a note editor stays with the text, not the board', async ({ page }) => {
  await openBoard(page, 'undo');
  await railButton(page, 'Sticky note').click();
  // Above the empty board's buttons (#18), which keep their clicks.
  await click(page, 400, 200);
  await expect(noteEditor(page)).toBeFocused();
  await page.keyboard.type('Hi');
  await page.keyboard.press(undoKey);
  await expect(noteEditor(page)).toBeFocused();
  expect(await stickies(page)).toHaveLength(1);
});

const textEditor = (page: Page) => page.getByRole('textbox', { name: 'Text', exact: true });

test('dragging a note straight out of a typed text box undoes only the drag', async ({ page }) => {
  await openBoard(page, 'undo');
  const [id = ''] = await seed(page, [note(600, 150)]);
  await page.keyboard.press('t');
  await click(page, 200, 200);
  await expect(textEditor(page)).toBeFocused();
  await page.keyboard.type('Hi');
  await drag(page, [700, 250], [800, 350]);
  await expect.poll(() => objectById(page, id)).toMatchObject({ x: 700, y: 250 });

  await page.keyboard.press(undoKey);
  await expect.poll(() => objectById(page, id)).toMatchObject({ x: 600, y: 150 });
  expect((await objects(page)).map((object) => object.type).sort()).toEqual(['sticky', 'text']);
  await page.keyboard.press(undoKey);
  await expect.poll(async () => (await objects(page)).map((object) => object.id)).toEqual([id]);
});

test('dragging a note straight out of an empty text box undoes only the drag', async ({ page }) => {
  await openBoard(page, 'undo');
  await railButton(page, 'Sticky note').click();
  await click(page, 700, 250);
  await page.keyboard.press('Escape');
  await expect.poll(() => stickies(page)).toHaveLength(1);
  const [created] = await stickies(page);
  if (!created) throw new Error('no note');

  await page.keyboard.press('t');
  await click(page, 200, 200);
  await expect(textEditor(page)).toBeFocused();
  await drag(page, [700, 250], [800, 350]);
  await expect.poll(async () => (await stickies(page))[0]?.x).toBeCloseTo(created.x + 100, 6);
  expect(await objects(page)).toHaveLength(1);

  // One undo puts the note back; it doesn't also take back the note's creation.
  await page.keyboard.press(undoKey);
  await expect.poll(async () => (await stickies(page))[0]?.x).toBeCloseTo(created.x, 6);
  expect(await objects(page)).toHaveLength(1);
});
