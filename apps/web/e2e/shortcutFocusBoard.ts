import { expect, type Page } from '@playwright/test';
import { board, click, note, objects, onBoard, openBoard, seed, selection } from './selectionBoard';
import { stubGateway } from './syncStub';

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

/**
 * Runs `press` (a Backspace) and checks the page doesn't go back. Going back is
 * asynchronous, so this waits a second for a navigation that must not come.
 */
async function expectPageKept(page: Page, press: () => Promise<void>) {
  const url = page.url();
  const left = page.waitForURL((now) => now.href !== url, { timeout: 1000 });
  await press();
  await expect(left).rejects.toThrow();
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
export async function expectRailKeepsItsKeys(page: Page) {
  await twoNotesFirstSelected(page);
  const select = railButton(page, 'Select');
  await select.focus();
  // Backspace on a control never goes back a page (it would in Playwright's WebKit).
  await expectPageKept(page, () => page.keyboard.press('Backspace'));
  await expect(select).toBeFocused();
  await expectKeysLeaveSelection(page, SELECTION_KEYS);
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

export const RING = 'solid rgb(176, 80, 44)';

/**
 * The ring shows whenever focus reached the board by a key (Tab, Shift+Tab, Escape),
 * whatever presses came before, and never right after a press on the board.
 */
export async function expectRingOnKeyboardFocusOnly(page: Page) {
  await twoNotesFirstSelected(page);
  await expect(board(page)).toBeFocused();
  expect(await boardRing(page)).toBe('none');

  // Escape from a control.
  await railButton(page, 'Select').focus();
  await page.keyboard.press('Escape');
  await expect(board(page)).toBeFocused();
  expect(await boardRing(page)).toBe(RING);

  // A click on the focused board hides it.
  await click(page, 600, 500);
  await expect(board(page)).toBeFocused();
  expect(await boardRing(page)).toBe('none');

  // A canvas click, then Tab away and Shift+Tab back.
  await page.keyboard.press('Tab');
  await expect(board(page)).not.toBeFocused();
  await tabToBoard(page, 'Shift+Tab');
  expect(await boardRing(page)).toBe(RING);

  // Nothing focused, a click on a control, then Tab from the top bar.
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await zoomGroup(page).getByRole('button', { name: 'Zoom in' }).click();
  await topBar(page).getByRole('button', { name: 'Export' }).focus();
  await page.keyboard.press('Tab');
  await expect(board(page)).toBeFocused();
  expect(await boardRing(page)).toBe(RING);

  // A rail button with keyboard focus, a click on a control, then Shift+Tab.
  await railButton(page, 'Select').focus();
  await zoomGroup(page).getByRole('button', { name: 'Zoom out' }).click();
  await expect(railButton(page, 'Select')).toBeFocused();
  await tabToBoard(page, 'Shift+Tab');
  expect(await boardRing(page)).toBe(RING);
}

/** Drags with the given mouse button from one board point to another. */
async function dragWith(page: Page, button: 'left' | 'middle', from: number[], to: number[]) {
  const start = await onBoard(page, from[0] ?? 0, from[1] ?? 0);
  const end = await onBoard(page, to[0] ?? 0, to[1] ?? 0);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down({ button });
  await page.mouse.move(end.x, end.y, { steps: 6 });
  await page.mouse.up({ button });
}

/** ⌘A, the arrows, ⌘D and Delete all act on the board: focus is on it. */
async function expectAllKeysAct(page: Page) {
  await expect(board(page)).toBeFocused();
  await page.keyboard.press('ControlOrMeta+a');
  const before = await objects(page);
  expect(await selection(page)).toEqual(before.map((object) => object.id));
  await page.keyboard.press('ArrowRight');
  expect((await objects(page)).map(({ x }) => x)).toEqual(before.map(({ x }) => x + 1));
  await page.keyboard.press('ControlOrMeta+d');
  expect(await objects(page)).toHaveLength(before.length * 2);
  await page.keyboard.press('Delete');
  expect(await objects(page)).toHaveLength(before.length);
}

/**
 * Pans with the Hand tool, the middle button and Space each start with focus off the
 * board (a rail button, or nothing) and end with it on the board.
 */
export async function expectPansFocusBoard(page: Page) {
  await twoNotesFirstSelected(page);
  const hand = railButton(page, 'Hand');
  await hand.focus();
  await page.keyboard.press('Enter');
  await expect(hand).toHaveAttribute('aria-pressed', 'true');
  await dragWith(page, 'left', [700, 500], [650, 450]);
  await expect(board(page)).toBeFocused();
  await page.keyboard.press('v');
  await expect(railButton(page, 'Select')).toHaveAttribute('aria-pressed', 'true');
  await expectAllKeysAct(page);

  await railButton(page, 'Select').focus();
  await dragWith(page, 'middle', [700, 500], [650, 450]);
  await expectAllKeysAct(page);

  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.down('Space');
  await dragWith(page, 'left', [700, 500], [650, 450]);
  await page.keyboard.up('Space');
  await expectAllKeysAct(page);
}

/**
 * Clicks on the selection toolbar, the rail and the zoom controls act without taking
 * focus, so the keys still act on the board afterwards.
 */
export async function expectClicksKeepFocusOnBoard(page: Page) {
  await twoNotesFirstSelected(page);
  const bar = selectionToolbar(page);
  const clicks = [
    bar.getByRole('button', { name: 'Peach' }),
    bar.getByRole('button', { name: 'Duplicate' }),
    railButton(page, 'Undo'),
    railButton(page, 'Redo'),
    zoomGroup(page).getByRole('button', { name: 'Zoom out' }),
    zoomGroup(page).getByRole('button', { name: 'Zoom in' }),
    railButton(page, 'Select'),
  ];
  for (const control of clicks) {
    await control.click();
    await expect(board(page)).toBeFocused();
  }
  expect(await objects(page)).toHaveLength(3);
  await expectAllKeysAct(page);
}

/**
 * The export menu and the Aa sizes, opened with a click, close with Escape or a click
 * outside and leave focus on the board, where it was before.
 */
export async function expectClickedPopupsReturnFocus(page: Page) {
  await twoNotesFirstSelected(page);
  const exportButton = topBar(page).getByRole('button', { name: 'Export' });
  const menu = page.getByRole('menu');
  await exportButton.click();
  await expect(menu.getByRole('menuitem').first()).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(board(page)).toBeFocused();

  await exportButton.click();
  await expect(menu).toBeVisible();
  await click(page, 700, 500);
  await expect(menu).toHaveCount(0);
  await expect(board(page)).toBeFocused();
  await click(page, 200, 200);

  await exportButton.click();
  await exportButton.click();
  await expect(menu).toHaveCount(0);
  await expect(board(page)).toBeFocused();

  // A click outside on a button that doesn't take focus: back to the board, too.
  await exportButton.click();
  await expect(menu).toBeVisible();
  await railButton(page, 'Select').click();
  await expect(menu).toHaveCount(0);
  await expect(board(page)).toBeFocused();

  const aa = selectionToolbar(page).getByRole('button', { name: 'Font size' });
  await aa.click();
  await expect(aa).toHaveAttribute('aria-expanded', 'true');
  await expect(board(page)).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(aa).toHaveAttribute('aria-expanded', 'false');
  await expect(board(page)).toBeFocused();

  await aa.click();
  await selectionToolbar(page).getByRole('button', { name: 'Large' }).click();
  await expect(aa).toHaveAttribute('aria-expanded', 'false');
  await expect(board(page)).toBeFocused();

  // A click outside on the canvas (the selected note) closes the sizes too.
  await aa.click();
  await expect(aa).toHaveAttribute('aria-expanded', 'true');
  await click(page, 200, 200);
  await expect(aa).toHaveAttribute('aria-expanded', 'false');
  await expect(board(page)).toBeFocused();

  // Opened from the keyboard, then a click outside on a button: the keys go to the
  // board, not back to the trigger.
  await exportButton.focus();
  await page.keyboard.press('ArrowDown');
  await expect(menu.getByRole('menuitem').first()).toBeFocused();
  await railButton(page, 'Select').click();
  await expect(menu).toHaveCount(0);
  await expect(board(page)).toBeFocused();

  await aa.focus();
  await page.keyboard.press('Enter');
  await page.keyboard.press('ArrowLeft');
  await expect(selectionToolbar(page).getByRole('button', { name: 'Large' })).toBeFocused();
  await zoomGroup(page).getByRole('button', { name: 'Zoom out' }).click();
  await expect(aa).toHaveAttribute('aria-expanded', 'false');
  await expect(board(page)).toBeFocused();
  await expectAllKeysAct(page);
}

/**
 * Before joining, Backspace on the join card's backdrop or its button keeps the page
 * (it would go back in Playwright's WebKit), and still edits the name field.
 */
export async function expectJoinCardKeepsPage(page: Page) {
  await stubGateway(page);
  await page.route('**/api/boards/*', (route) =>
    route.fulfill({ json: { slug: 'join-backspace', displayName: 'Join backspace' } }),
  );
  await page.goto('/');
  await page.goto('/b/join-backspace');
  const card = page.getByRole('dialog', { name: /You’re joining/ });
  const name = page.getByRole('textbox', { name: 'Your name' });
  await expect(card).toBeVisible();

  await page.mouse.click(10, 400);
  await expectPageKept(page, () => page.keyboard.press('Backspace'));
  await expect(card).toBeVisible();

  const enter = page.getByRole('button', { name: 'Enter the nook' });
  await enter.focus();
  await expectPageKept(page, () => page.keyboard.press('Backspace'));
  await expect(enter).toBeFocused();

  await name.fill('Sara');
  await expectPageKept(page, () => name.press('Backspace'));
  await expect(name).toHaveValue('Sar');
}
