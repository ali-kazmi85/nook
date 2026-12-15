import { expect, test } from '@playwright/test';

test('home page shows the API health response', async ({ page }) => {
  await page.goto('/');

  await expect(page.getByRole('heading', { name: 'Nook' })).toBeVisible();
  await expect(page.getByTestId('api-health')).toHaveText(/^API ok · version \S+$/);
});
