import { expect, type Page } from '@playwright/test';
import { click, expectMoveAndResize, objectById, objects, openBoard } from './selectionBoard';

/** Helpers for the undo and redo tests (#17), shared by Chromium and WebKit. */

export const undoKey = 'ControlOrMeta+z';
export const redoKey = 'ControlOrMeta+Shift+z';

export const railButton = (page: Page, name: string) =>
  page.getByRole('toolbar', { name: 'Tools' }).getByRole('button', { name, exact: true });

export const noteEditor = (page: Page) => page.getByRole('textbox', { name: 'Note text' });

export const stickies = async (page: Page) =>
  (await objects(page)).filter((object) => object.type === 'sticky');

/** Waits until the rail's undo and redo buttons are disabled (or enabled) as given. */
export async function expectRailDisabled(page: Page, disabled: { undo: boolean; redo: boolean }) {
  for (const [name, off] of [
    ['Undo', disabled.undo],
    ['Redo', disabled.redo],
  ] as const) {
    if (off) await expect(railButton(page, name)).toHaveAttribute('aria-disabled', 'true');
    else await expect(railButton(page, name)).not.toHaveAttribute('aria-disabled');
  }
}

/**
 * Adds a note, then clicks the rail's Undo while an empty text box from the text tool
 * is open: the box goes, and undo takes back the note, not an invisible text box.
 */
export async function expectUndoPastAbandonedText(page: Page) {
  await openBoard(page, 'undo');
  await railButton(page, 'Sticky note').click();
  await click(page, 600, 400);
  await page.keyboard.press('Escape');
  await expect.poll(() => stickies(page)).toHaveLength(1);

  await page.keyboard.press('t');
  await click(page, 200, 200);
  await expect(page.getByRole('textbox', { name: 'Text', exact: true })).toBeFocused();
  await railButton(page, 'Undo').click();
  await expect.poll(() => objects(page)).toEqual([]);
  await expectRailDisabled(page, { undo: true, redo: false });
}

/** A move and then a resize undo one at a time, and redo back, from the keyboard. */
export async function expectUndoMoveAndResize(page: Page) {
  const id = await expectMoveAndResize(page);
  const resized = await objectById(page, id);
  await page.keyboard.press(undoKey);
  await expect.poll(() => objectById(page, id)).toMatchObject({ x: 300, y: 200, w: 200, h: 200 });
  await page.keyboard.press(undoKey);
  await expect.poll(() => objectById(page, id)).toMatchObject({ x: 200, y: 150, w: 200, h: 200 });
  await page.keyboard.press(redoKey);
  await page.keyboard.press(redoKey);
  await expect.poll(() => objectById(page, id)).toEqual(resized);
}
