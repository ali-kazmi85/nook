import { clientMetricsSchema, SyncCloseCode } from '@nook/shared';
import { expect, test, type Page, type Request } from '@playwright/test';
import { stubGateway } from './syncStub';

/**
 * The client metrics beacon (#27): a production build reports its load time, each
 * connection's time to sync and its reconnects to `/api/metrics`, which the local API
 * takes (204) and logs. The gateway is a stub; the beacons reach the real API. The whole
 * suite's tabs share this machine's address, and so its 60 beacons a minute (a busy run
 * opens more boards than that), so a 429 is the limit doing its job, not a refusal of the
 * beacon; the API's answers are covered in `apps/api/src/metrics/routes.test.ts`.
 */

const isBeacon = (request: Request) =>
  request.method() === 'POST' && new URL(request.url()).pathname === '/api/metrics';

/** The parsed body of the next beacon, once the API has taken it (or rate-limited it). */
async function nextBeacon(page: Page, trigger: () => Promise<unknown>) {
  const [request] = await Promise.all([page.waitForRequest(isBeacon), trigger()]);
  const response = await request.response();
  expect([204, 429]).toContain(response?.status());
  return clientMetricsSchema.parse(request.postDataJSON());
}

async function openBoard(page: Page) {
  const gateway = await stubGateway(page);
  await page.route('**/api/boards/*', (route) =>
    route.fulfill({ json: { slug: 'beacon', displayName: 'Beacon' } }),
  );
  await page.addInitScript(() => sessionStorage.setItem('nook:display-name', 'Ali'));
  return gateway;
}

test('a tab opened on a board reports its load and time to sync once Live, then its reconnects when hidden', async ({
  page,
}) => {
  const gateway = await openBoard(page);

  const first = await nextBeacon(page, () => page.goto('/b/beacon'));
  await expect(page.getByRole('banner').getByRole('status')).toHaveText('Live');
  expect(first.reconnects).toBe(0);
  expect(first.syncMs).toHaveLength(1);
  expect(first.loadMs).toBeGreaterThan(0);
  expect(first.loadMs).toBeGreaterThanOrEqual(first.syncMs[0] ?? Infinity);

  // A planned rotation: the next socket syncs at once, and nothing is sent until hidden.
  let beacons = 0;
  page.on('request', (request) => {
    if (isBeacon(request)) beacons += 1;
  });
  await gateway.sockets[0]?.route.close({ code: SyncCloseCode.rotate, reason: 'rotate' });
  await expect.poll(() => gateway.sockets.length).toBe(2);
  await expect(page.getByRole('banner').getByRole('status')).toHaveText('Live');
  expect(beacons).toBe(0);

  const hidden = await nextBeacon(page, () =>
    page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    }),
  );
  expect(hidden).toEqual({ syncMs: [expect.any(Number)], reconnects: 1 });
});

test('a board reached from the landing page reports no load time', async ({ page }) => {
  await openBoard(page);
  await page.route('**/api/boards', (route) =>
    route.fulfill({ json: { slug: 'beacon', displayName: 'Beacon', created: false } }),
  );
  await page.goto('/');
  await page.getByRole('textbox', { name: 'Board name' }).fill('beacon');
  await page.getByRole('textbox', { name: 'Your name' }).fill('Ali');

  const beacon = await nextBeacon(page, () =>
    page.getByRole('textbox', { name: 'Board name' }).press('Enter'),
  );
  expect(beacon).toEqual({ syncMs: [expect.any(Number)], reconnects: 0 });
});

for (const path of ['/b/RETRO', '/b/Team%20Retro']) {
  test(`a tab opened on a hand-typed link (${path}) still reports its load time`, async ({
    page,
  }) => {
    await openBoard(page);

    const beacon = await nextBeacon(page, () => page.goto(path));
    await expect(page).not.toHaveURL(new RegExp(`${path}$`));
    expect(beacon.loadMs).toBeGreaterThan(0);
  });
}
