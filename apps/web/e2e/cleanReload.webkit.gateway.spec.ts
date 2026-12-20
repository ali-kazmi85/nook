import { test } from '@playwright/test';
import { expectCleanLoadAndReload } from './cleanReload';
import { canCreateBoards, NO_DB_REASON } from './database';

/**
 * A board's loads and reloads log no console errors and no CSP violations (#238), in
 * WebKit, which reported the refused stylesheet.
 * Each load opens a socket, so this runs with the gateway specs, one test at a time.
 */

test.skip(!canCreateBoards && !process.env.CI, NO_DB_REASON);

test('a board loads and reloads with no console errors (WebKit)', async ({ page }) => {
  await expectCleanLoadAndReload(page, 'board');
});
