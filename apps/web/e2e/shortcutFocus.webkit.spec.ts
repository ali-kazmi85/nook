import { test } from '@playwright/test';
import {
  expectCanvasTakesKeysBack,
  expectRailKeepsItsKeys,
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
