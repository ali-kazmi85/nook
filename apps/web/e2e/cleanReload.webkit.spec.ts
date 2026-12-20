import { test } from '@playwright/test';
import { expectCleanLoadAndReload } from './cleanReload';
import { canCreateBoards, NO_DB_REASON } from './database';

/** Reloads log no console errors and no CSP violations (#238), in WebKit, which reported the refused stylesheet. */

test('the landing page loads and reloads with no console errors (WebKit)', async ({ page }) => {
  await expectCleanLoadAndReload(page, 'landing');
});

test('a board loads and reloads with no console errors (WebKit)', async ({ page }) => {
  test.skip(!canCreateBoards && !process.env.CI, NO_DB_REASON);
  await expectCleanLoadAndReload(page, 'board');
});
