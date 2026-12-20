import { test } from '@playwright/test';
import { expectCleanLoadAndReload } from './cleanReload';

/**
 * The landing page's loads and reloads log no console errors and no CSP violations
 * (#238), in WebKit, which reported the refused stylesheet.
 */

test('the landing page loads and reloads with no console errors (WebKit)', async ({ page }) => {
  await expectCleanLoadAndReload(page, 'landing');
});
