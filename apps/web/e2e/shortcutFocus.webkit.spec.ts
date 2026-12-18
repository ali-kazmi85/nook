import { test } from '@playwright/test';
import {
  expectCanvasTakesKeysBack,
  expectClickedPopupsReturnFocus,
  expectClicksKeepFocusOnBoard,
  expectPansFocusBoard,
  expectEscapeClosesPopupsFirst,
  expectJoinCardKeepsPage,
  expectEscapeReturnsToBoard,
  expectRailKeepsItsKeys,
  expectRingOnKeyboardFocusOnly,
  expectTabReachesBoard,
} from './shortcutFocusBoard';

/** Selection shortcuts and board focus (#78) in WebKit, which doesn't focus clicked buttons. */

test('a focused rail button keeps the selection shortcuts off the selection (WebKit)', async ({
  page,
}) => {
  // Playwright's WebKit goes back a page on Backspace outside a field unless the board stops it.
  await expectRailKeepsItsKeys(page);
});

test('clicking the canvas after a rail button gives the shortcuts back (WebKit)', async ({
  page,
}) => {
  await expectCanvasTakesKeysBack(page);
});

test('Tab and Shift+Tab reach the board from the top bar, the rail and the zoom controls (WebKit)', async ({
  page,
}) => {
  await expectTabReachesBoard(page);
});

test('Escape on a rail, zoom, top-bar or toolbar control hands focus to the board (WebKit)', async ({
  page,
}) => {
  await expectEscapeReturnsToBoard(page);
});

test('Escape in an open menu or the sizes popover only closes it (WebKit)', async ({ page }) => {
  await expectEscapeClosesPopupsFirst(page);
});

test('the board shows the focus ring on keyboard focus, not after a click (WebKit)', async ({
  page,
}) => {
  await expectRingOnKeyboardFocusOnly(page);
});

test('pans with the Hand tool, the middle button and Space leave the keys on the board (WebKit)', async ({
  page,
}) => {
  await expectPansFocusBoard(page);
});

test('clicks on toolbar, rail and zoom buttons leave the keys on the board (WebKit)', async ({
  page,
}) => {
  await expectClicksKeepFocusOnBoard(page);
});

test('the export menu and the sizes, opened by click, hand focus back to the board (WebKit)', async ({
  page,
}) => {
  await expectClickedPopupsReturnFocus(page);
});

test('Backspace on the join card keeps the page and still edits the name (WebKit)', async ({
  page,
}) => {
  await expectJoinCardKeepsPage(page);
});
