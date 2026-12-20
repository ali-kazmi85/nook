import { test } from '@playwright/test';
import { expectCleanLoadAndReload } from './cleanReload';

/** The landing page's loads and reloads log no console errors or CSP violations (#238). */

test('the landing page loads and reloads with no console errors', async ({ page }) => {
  await expectCleanLoadAndReload(page, 'landing');
});
