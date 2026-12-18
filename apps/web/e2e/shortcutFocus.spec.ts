import { expect, test, type Page } from '@playwright/test';
import { board, click, objectById, onBoard, selection } from './selectionBoard';
import {
  expectCanvasTakesKeysBack,
  expectClickedPopupsReturnFocus,
  expectClicksKeepFocusOnBoard,
  expectPansFocusBoard,
  expectEscapeClosesPopupsFirst,
  expectJoinCardKeepsPage,
  expectEscapeReturnsToBoard,
  expectKeysLeaveSelection,
  expectRailKeepsItsKeys,
  expectRingOnKeyboardFocusOnly,
  expectTabReachesBoard,
  SELECTION_KEYS,
  twoNotesFirstSelected,
} from './shortcutFocusBoard';

/** Selection shortcuts act only while focus is on the board, not on a control (#78). */

const zoomGroup = (page: Page) => page.getByRole('group', { name: 'Zoom' });
const toolbar = (page: Page) => page.getByRole('toolbar', { name: 'Selection' });

test('a focused rail button keeps the selection shortcuts off the selection', async ({ page }) => {
  await expectRailKeepsItsKeys(page);
});

test('a focused zoom control keeps the selection shortcuts off the selection', async ({ page }) => {
  await twoNotesFirstSelected(page);
  const zoomIn = zoomGroup(page).getByRole('button', { name: 'Zoom in' });
  await zoomIn.focus();
  await expectKeysLeaveSelection(page, SELECTION_KEYS);
  await expect(zoomIn).toBeFocused();
  const percent = zoomGroup(page).getByRole('button', { name: /reset to 100%/ });
  await expect(percent).toHaveText('100%');
  await page.keyboard.press('Enter');
  await expect(percent).not.toHaveText('100%');
});

test('a focused selection-toolbar button keeps Delete and Backspace off the selection', async ({
  page,
}) => {
  const [a] = await twoNotesFirstSelected(page);
  const bar = toolbar(page);
  await bar.getByRole('button', { name: 'Butter' }).focus();
  await expectKeysLeaveSelection(page, ['Delete', 'Backspace', 'ArrowUp', 'ArrowDown']);
  await page.keyboard.press('ArrowRight');
  await expect(bar.getByRole('button', { name: 'Peach' })).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect(bar.getByRole('button', { name: 'Butter' })).toBeFocused();
  expect(await objectById(page, a ?? '')).toMatchObject({ x: 100, y: 100 });

  await page.keyboard.press('End');
  await expect(bar.getByRole('button', { name: 'Delete' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect.poll(() => selection(page)).toEqual([]);
  await expect(board(page)).toBeFocused();
});

test('clicking the canvas after a rail button gives the shortcuts back', async ({ page }) => {
  await expectCanvasTakesKeysBack(page);
});

test('typing in a note still edits the text, then Escape hands keys back to the board', async ({
  page,
}) => {
  const [a] = await twoNotesFirstSelected(page);
  const at = await onBoard(page, 200, 200);
  await page.mouse.dblclick(at.x, at.y);
  await expect(page.getByRole('textbox', { name: 'Note text' })).toBeFocused();
  await page.keyboard.type('Hey');
  await page.keyboard.press('Backspace');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('Delete');
  await page.keyboard.press('Escape');
  await expect(board(page)).toBeFocused();
  expect(await objectById(page, a ?? '')).toMatchObject({ x: 100, y: 100, text: 'H' });

  await click(page, 200, 200);
  await page.keyboard.press('ArrowRight');
  expect(await objectById(page, a ?? '')).toMatchObject({ x: 101, y: 100 });
});

test('Tab and Shift+Tab reach the board from the top bar, the rail and the zoom controls', async ({
  page,
}) => {
  await expectTabReachesBoard(page);
});

test('Escape on a rail, zoom, top-bar or toolbar control hands focus to the board', async ({
  page,
}) => {
  await expectEscapeReturnsToBoard(page);
});

test('Escape in an open menu or the sizes popover only closes it', async ({ page }) => {
  await expectEscapeClosesPopupsFirst(page);
});

test('the board shows the focus ring on keyboard focus, not after a click', async ({ page }) => {
  await expectRingOnKeyboardFocusOnly(page);
});

test('pans with the Hand tool, the middle button and Space leave the keys on the board', async ({
  page,
}) => {
  await expectPansFocusBoard(page);
});

test('clicks on toolbar, rail and zoom buttons leave the keys on the board', async ({ page }) => {
  await expectClicksKeepFocusOnBoard(page);
});

test('the export menu and the sizes, opened by click, hand focus back to the board', async ({
  page,
}) => {
  await expectClickedPopupsReturnFocus(page);
});

test('Backspace on the join card keeps the page and still edits the name', async ({ page }) => {
  await expectJoinCardKeepsPage(page);
});
