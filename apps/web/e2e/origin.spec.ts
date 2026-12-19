import { expect, test, type Page } from '@playwright/test';
import { createBoard, hasLocalDb, NO_DB_REASON } from './database';

/**
 * The gateway refuses sockets opened by other sites (ADR-013, #149), through the real
 * stack: the page's WebSocket goes through the Vite preview proxy to the local API.
 * The foreign page is served by the test itself. Chromium's Local Network Access
 * checks would block that page's socket to localhost before it reached the gateway, so
 * they're off here: a deployed gateway isn't on the visitor's local network, so only
 * the gateway's own check stands between it and another site.
 */

test.skip(!hasLocalDb && !process.env.CI, NO_DB_REASON);

const FOREIGN = 'http://foreign-site.test';

test.use({ launchOptions: { args: ['--disable-features=LocalNetworkAccessChecks'] } });

/** Opens the board's socket from the page: `open` once upgraded, `refused` if it fails. */
function openSocket(page: Page, url: string): Promise<'open' | 'refused'> {
  return page.evaluate(
    (url) =>
      new Promise<'open' | 'refused'>((resolve) => {
        const ws = new WebSocket(url);
        ws.addEventListener('open', () => {
          ws.close();
          resolve('open');
        });
        ws.addEventListener('error', () => resolve('refused'));
      }),
    url,
  );
}

test('a page on another site cannot open a board socket; the app on its own origin can', async ({
  page,
  baseURL,
}) => {
  const slug = await createBoard();
  const socketUrl = new URL(`/api/sync/${slug}`, baseURL);
  socketUrl.protocol = 'ws:';

  await page.route(`${FOREIGN}/**`, (route) =>
    route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>other site</title>' }),
  );
  await page.goto(`${FOREIGN}/`);
  expect(await page.evaluate(() => location.origin)).toBe(FOREIGN);
  expect(await openSocket(page, socketUrl.href)).toBe('refused');

  await page.goto('/');
  expect(await openSocket(page, socketUrl.href)).toBe('open');
});

test('the board goes Live from its own origin', async ({ page }) => {
  const slug = await createBoard();
  await page.addInitScript(() => sessionStorage.setItem('nook:display-name', 'Ali'));
  await page.goto(`/b/${slug}`);
  await expect(page.getByRole('banner').getByRole('status')).toHaveText('Live');
});
