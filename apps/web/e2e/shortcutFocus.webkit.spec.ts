import { test } from '@playwright/test';
import {
  expectCanvasTakesKeysBack,
  expectEscapeClosesPopupsFirst,
  expectEscapeReturnsToBoard,
  expectRailKeepsItsKeys,
  expectRingOnKeyboardFocusOnly,
  expectTabReachesBoard,
  SELECTION_KEYS,
} from './shortcutFocusBoard';

/** Selection shortcuts and rail focus (#78) in WebKit, which doesn't focus clicked buttons. */

test('a focused rail button keeps the selection shortcuts off the selection (WebKit)', async ({
  page,
}) => {
  // Playwright's WebKit goes back a page on Backspace outside a field, so Chromium
  // covers Backspace on the rail.
  await expectRailKeepsItsKeys(
    page,
    SELECTION_KEYS.filter((key) => key !== 'Backspace'),
  );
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
