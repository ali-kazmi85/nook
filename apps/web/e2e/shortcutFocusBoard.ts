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

const zoomGroup = (page: Page) => page.getByRole('group', { name: 'Zoom' });
const selectionToolbar = (page: Page) => page.getByRole('toolbar', { name: 'Selection' });
const topBar = (page: Page) => page.getByRole('banner');

/** ⌘A, the arrows and Delete act on the selection: the keys are the board's again. */
async function expectBoardTakesKeys(page: Page, ids: readonly (string | undefined)[]) {
  await page.keyboard.press('ControlOrMeta+a');
  expect(await selection(page)).toEqual(ids);
  const before = await objects(page);
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowDown');
  expect((await objects(page)).map(({ x, y }) => ({ x, y }))).toEqual(
    before.map(({ x, y }) => ({ x: x + 1, y: y + 1 })),
  );
  await page.keyboard.press('Delete');
  expect(await objects(page)).toEqual([]);
}

/** Presses Shift+Tab (or Tab) until the board has focus, at most `limit` times. */
async function tabToBoard(page: Page, key: 'Tab' | 'Shift+Tab', limit = 12) {
  for (let presses = 0; presses < limit; presses++) {
    await page.keyboard.press(key);
    if (await board(page).evaluate((element) => element === document.activeElement)) return;
  }
  throw new Error(`${key} never reached the board`);
}

/**
 * The board is a tab stop: Tab from the top bar's last control lands on it, and
 * Shift+Tab from the rail and the zoom controls gets back to it.
 */
export async function expectTabReachesBoard(page: Page) {
  const ids = await twoNotesFirstSelected(page);
  await topBar(page).getByRole('button', { name: 'Export' }).focus();
  await page.keyboard.press('Tab');
  await expect(board(page)).toBeFocused();

  await railButton(page, 'Select').focus();
  await tabToBoard(page, 'Shift+Tab');
  await zoomGroup(page).getByRole('button', { name: 'Zoom in' }).focus();
  await tabToBoard(page, 'Shift+Tab');
  await expectBoardTakesKeys(page, ids);
}

/** Escape on any board control hands focus back to the board. */
export async function expectEscapeReturnsToBoard(page: Page) {
  const ids = await twoNotesFirstSelected(page);
  const controls = [
    railButton(page, 'Hand'),
    zoomGroup(page).getByRole('button', { name: 'Zoom out' }),
    topBar(page).getByRole('button', { name: 'Copy link' }),
    selectionToolbar(page).getByRole('button', { name: 'Duplicate' }),
  ];
  for (const control of controls) {
    await control.focus();
    await page.keyboard.press('Escape');
    await expect(board(page)).toBeFocused();
  }
  // Nothing changed on the way: the selection is still there for the keys.
  expect(await selection(page)).toEqual([ids[0]]);
  await expectBoardTakesKeys(page, ids);
}

/** Escape in an open menu or popover only closes it; the next Escape goes to the board. */
export async function expectEscapeClosesPopupsFirst(page: Page) {
  await twoNotesFirstSelected(page);
  const exportButton = topBar(page).getByRole('button', { name: 'Export' });
  await exportButton.focus();
  await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('menu')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);
  await expect(exportButton).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(board(page)).toBeFocused();

  const aa = selectionToolbar(page).getByRole('button', { name: 'Font size' });
  await aa.focus();
  await page.keyboard.press('Enter');
  await expect(aa).toHaveAttribute('aria-expanded', 'true');
  await page.keyboard.press('Escape');
  await expect(aa).toHaveAttribute('aria-expanded', 'false');
  await expect(aa).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(board(page)).toBeFocused();
}

/** The focus ring drawn over the board (its `::after`), as "style color", or none. */
export const boardRing = (page: Page) =>
  board(page).evaluate((element) => {
    const ring = getComputedStyle(element, '::after');
    return ring.content === 'none' ? 'none' : `${ring.outlineStyle} ${ring.outlineColor}`;
  });

/** Keyboard focus rings the board in clay; a click focuses it with no ring. */
export async function expectRingOnKeyboardFocusOnly(page: Page) {
  await twoNotesFirstSelected(page);
  await expect(board(page)).toBeFocused();
  expect(await boardRing(page)).toBe('none');

  await railButton(page, 'Select').focus();
  await page.keyboard.press('Escape');
  await expect(board(page)).toBeFocused();
  expect(await boardRing(page)).toBe('solid rgb(176, 80, 44)');

  await click(page, 600, 500);
  await expect(board(page)).toBeFocused();
  expect(await boardRing(page)).toBe('none');
}
