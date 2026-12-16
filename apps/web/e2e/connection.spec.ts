import { SyncCloseCode } from '@nook/shared';
import { expect, test } from '@playwright/test';
import { stubGateway } from './syncStub';

/** The sync provider's heartbeat (#46 wired up by #20), against a stub gateway. */

test('a socket that goes silent is closed with 4408 and replaced, once', async ({ page }) => {
  await page.clock.install();
  const gateway = await stubGateway(page);
  await page.route('**/api/boards/*', (route) =>
    route.fulfill({ json: { slug: 'quiet', displayName: 'Quiet' } }),
  );
  await page.addInitScript(() => sessionStorage.setItem('nook:display-name', 'Ali'));
  await page.goto('/b/quiet');
  const pill = page.getByRole('banner').getByRole('status');
  await expect(pill).toHaveText('Live');

  // The connection dies without a close frame: nothing arrives any more.
  gateway.silence();
  for (let elapsed = 0; elapsed < 30_000; elapsed += 5_000) {
    await page.clock.fastForward(5_000);
  }

  await expect.poll(() => gateway.sockets[0]?.closedWith).toBe(SyncCloseCode.deadSocket);
  await expect.poll(() => gateway.sockets.length).toBe(2);
  await expect(pill).toHaveText('Live');
  // The dead socket's own close event came later; it must not start another connection.
  await page.clock.fastForward(15_000);
  expect(gateway.sockets).toHaveLength(2);
  expect(gateway.sockets[1]?.closedWith).toBeNull();
});
