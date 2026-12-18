import { expect, type Page } from '@playwright/test';
import { board, click, note, objects, openBoard, seed, selection } from './selectionBoard';

/**
 * Selection shortcuts only act while focus is on the board, not on a control (#78).
 * Shared by Chromium and WebKit.
 */

/** Every selection shortcut: the arrows, Delete, Backspace, duplicate and select all. */
export const SELECTION_KEYS = [
  'ArrowLeft',
  'ArrowRight',
  'ArrowUp',
  'ArrowDown',
  'Delete',
  'Backspace',
  'ControlOrMeta+d',
  'ControlOrMeta+a',
] as const;

export const rail = (page: Page) => page.getByRole('toolbar', { name: 'Tools' });
const railButton = (page: Page, name: string) =>
  rail(page).getByRole('button', { name, exact: true });

/** Two notes at x = 100 and 400, y = 100, the first one selected; returns their ids. */
export async function twoNotesFirstSelected(page: Page) {
  await openBoard(page);
  const ids = await seed(page, [note(100, 100), note(400, 100)]);
  await click(page, 200, 200);
  expect(await selection(page)).toEqual([ids[0]]);
  return ids;
}

/** Presses keys and checks the board and the selection are just as they were. */
export async function expectKeysLeaveSelection(page: Page, keys: readonly string[]) {
  const before = await objects(page);
  const selected = await selection(page);
  for (const key of keys) await page.keyboard.press(key);
  expect(await objects(page)).toEqual(before);
  expect(await selection(page)).toEqual(selected);
}

/**
 * A focused rail button keeps every selection shortcut off the selection, while its own
 * arrows move the roving focus and Enter and Space pick the focused tool.
 */
export async function expectRailKeepsItsKeys(page: Page, keys: readonly string[] = SELECTION_KEYS) {
  await twoNotesFirstSelected(page);
  const select = railButton(page, 'Select');
  await select.focus();
  await expectKeysLeaveSelection(page, keys);
  await expect(select).toBeFocused();

  await page.keyboard.press('ArrowDown');
  await expect(railButton(page, 'Hand')).toBeFocused();
  await page.keyboard.press('Space');
  await expect(railButton(page, 'Hand')).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('ArrowLeft');
  await expect(select).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(railButton(page, 'Hand')).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await expect(select).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(select).toHaveAttribute('aria-pressed', 'true');
}

/** After a rail button was clicked, clicking the canvas gives the shortcuts back. */
export async function expectCanvasTakesKeysBack(page: Page) {
  const [a] = await twoNotesFirstSelected(page);
  await railButton(page, 'Select').click();
  await click(page, 200, 200);
  await expect(board(page)).toBeFocused();

  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Shift+ArrowDown');
  expect((await objects(page)).find((object) => object.id === a)).toMatchObject({
    x: 101,
    y: 110,
  });
  await page.keyboard.press('ControlOrMeta+d');
  expect(await objects(page)).toHaveLength(3);
  await page.keyboard.press('ControlOrMeta+a');
  expect(await selection(page)).toHaveLength(3);
  await page.keyboard.press('Delete');
  expect(await objects(page)).toEqual([]);

  const [c] = await seed(page, [note(100, 100)]);
  await click(page, 200, 200);
  expect(await selection(page)).toEqual([c]);
  await page.keyboard.press('Backspace');
  expect(await objects(page)).toEqual([]);
}
