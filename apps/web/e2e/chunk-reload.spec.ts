import { expect, test } from '@playwright/test';
import { stubGateway } from './syncStub';

/**
 * A tab opened before a deploy asks for a board chunk that no longer exists. It
 * reloads once, then offers a Reload button instead of a blank page.
 */
test('a missing board chunk reloads once, then offers Reload', async ({ page }) => {
  await stubGateway(page);
  await page.route('**/api/boards/*', (route) =>
    route.fulfill({ json: { slug: 'retro', displayName: 'Retro' } }),
  );
  await page.addInitScript(() => sessionStorage.setItem('nook:display-name', 'Ali'));
  const chunk = '**/assets/BoardPage-*.js';
  await page.route(chunk, (route) => route.abort());
  let documents = 0;
  page.on('request', (request) => {
    if (request.resourceType() === 'document') documents++;
  });

  await page.goto('/b/retro');

  const reload = page.getByRole('button', { name: 'Reload' });
  await expect(reload).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Couldn’t load this nook.' })).toBeVisible();
  expect(documents).toBe(2);

  await page.unroute(chunk);
  await reload.click();
  await expect(page.getByRole('banner').getByRole('heading', { level: 1 })).toHaveText('Retro');
  expect(documents).toBe(3);
  expect(await page.evaluate(() => sessionStorage.getItem('nook:chunk-reload'))).toBeNull();
});
