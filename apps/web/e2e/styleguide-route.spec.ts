import { expect, test, type Page } from '@playwright/test';

/** The style guide is a route of the app router (#34), in builds that include it. */

const guideHeading = (page: Page) =>
  page.getByRole('heading', { name: 'Warm paper, soft ink, one clay accent.' });
const landingHeading = (page: Page) => page.getByRole('heading', { name: /One name/ });

/** An in-app navigation, as the router's `navigate` makes it: no page load. */
async function pushPath(page: Page, path: string) {
  await page.evaluate((to) => {
    window.history.pushState(null, '', to);
    window.dispatchEvent(new PopStateEvent('popstate'));
  }, path);
}

test('in-app navigation goes into and out of the style guide without a reload', async ({
  page,
}) => {
  let documents = 0;
  page.on('request', (request) => {
    if (request.resourceType() === 'document') documents++;
  });

  await page.goto('/_styleguide');
  await expect(guideHeading(page)).toBeVisible();

  await pushPath(page, '/');
  await expect(landingHeading(page)).toBeVisible();
  await expect(guideHeading(page)).toHaveCount(0);

  await page.goBack();
  await expect(page).toHaveURL(/\/_styleguide$/);
  await expect(guideHeading(page)).toBeVisible();
  await expect(landingHeading(page)).toHaveCount(0);

  await page.goForward();
  await expect(landingHeading(page)).toBeVisible();

  await pushPath(page, '/_styleguide');
  await expect(guideHeading(page)).toBeVisible();
  expect(documents).toBe(1);
});

test('a missing style guide chunk reloads once, then offers Reload', async ({ page }) => {
  const chunk = '**/assets/StyleGuide-*.js';
  await page.route(chunk, (route) => route.abort());
  let documents = 0;
  page.on('request', (request) => {
    if (request.resourceType() === 'document') documents++;
  });

  await page.goto('/_styleguide');

  const reload = page.getByRole('button', { name: 'Reload' });
  await expect(reload).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Couldn’t load this nook.' })).toBeVisible();
  expect(documents).toBe(2);

  await page.unroute(chunk);
  await reload.click();
  await expect(guideHeading(page)).toBeVisible();
  expect(documents).toBe(3);
});
