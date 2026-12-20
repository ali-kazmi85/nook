import { HEARTBEAT_FRAME, statusColors, SyncMessage } from '@nook/shared';
import { expect, type Browser, type Page } from '@playwright/test';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import * as sync from 'y-protocols/sync';
import * as Y from 'yjs';

/**
 * The Syncing status (#242) at every size the top bar has, against a stub gateway whose
 * step 2 never finishes: it answers the page's step 1 with its own step 1 and a step 2
 * piece every 2 s, and answers heartbeats, so the board stays mid-download.
 */

export const VIEWPORTS = [
  { width: 1440, height: 900 },
  { width: 1024, height: 768 },
  { width: 1280, height: 720 },
  { width: 390, height: 844 },
];

/** A CSS hex color as the rgb() a computed style gives. */
const rgb = (hex: string) => {
  const n = Number.parseInt(hex.slice(1), 16);
  return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`;
};

function frame(write: (e: encoding.Encoder) => void): Buffer {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, SyncMessage.sync);
  write(encoder);
  return Buffer.from(encoding.toUint8Array(encoder));
}

/** Opens a board at `viewport` whose download stays under way. */
async function openMidDownload(browser: Browser, viewport: { width: number; height: number }) {
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  const server = new Y.Doc();
  let pieces = 0;
  await page.routeWebSocket(/\/api\/sync\//, (route) => {
    let timer: ReturnType<typeof setInterval> | undefined;
    const piece = () => {
      server.getMap('meta').set(`piece-${pieces++}`, 'm'.repeat(200));
      const update = Y.encodeStateAsUpdate(server);
      route.send(frame((e) => sync.writeUpdate(e, update)));
    };
    route.onMessage((message) => {
      if (typeof message === 'string') return;
      const decoder = decoding.createDecoder(new Uint8Array(message));
      const type = decoding.readVarUint(decoder);
      if (type === SyncMessage.heartbeat) route.send(Buffer.from(HEARTBEAT_FRAME));
      if (type !== SyncMessage.sync || decoding.readVarUint(decoder) !== 0 || timer) return;
      route.send(frame((e) => sync.writeSyncStep1(e, server)));
      piece();
      timer = setInterval(piece, 2_000);
    });
    route.onClose(() => clearInterval(timer));
  });
  await page.route('**/api/boards/*', (route) =>
    route.fulfill({ json: { slug: 'big-board', displayName: 'Big board' } }),
  );
  await page.addInitScript(() => sessionStorage.setItem('nook:display-name', 'Ali'));
  await page.goto('/b/big-board');
  return page;
}

/** Nothing in the top bar spills out of it or past the window's edge. */
async function expectFits(page: Page, status: ReturnType<Page['locator']>) {
  const header = await page.getByRole('banner').boundingBox();
  const box = await status.boundingBox();
  if (!header || !box) throw new Error('no box');
  const viewport = page.viewportSize();
  expect(box.x).toBeGreaterThanOrEqual(header.x);
  expect(box.x + box.width).toBeLessThanOrEqual(header.x + header.width);
  expect(box.y).toBeGreaterThanOrEqual(header.y);
  expect(box.y + box.height).toBeLessThanOrEqual(header.y + header.height);
  expect(box.x + box.width).toBeLessThanOrEqual(viewport?.width ?? 0);
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
}

/**
 * At each viewport: the top bar's status says Syncing, in the Reconnecting colors, and
 * fits; on phones, as the dot named Syncing.
 */
export async function expectSyncingAtEveryViewport(browser: Browser) {
  const colors = statusColors.reconnecting;
  for (const viewport of VIEWPORTS) {
    const page = await openMidDownload(browser, viewport);
    const header = page.getByRole('banner');
    const pill = header.getByRole('status');
    const dot = header.getByRole('img', { name: 'Syncing', exact: true });
    const status = viewport.width <= 480 ? dot : pill;
    await expect(status).toBeVisible();
    await expect(status).toHaveAttribute('data-status', 'syncing');
    if (status === pill) {
      await expect(pill).toHaveText('Syncing');
      await expect(pill).toHaveCSS('background-color', rgb(colors.background));
      await expect(pill).toHaveCSS('color', rgb(colors.text));
    } else await expect(dot).toHaveAttribute('title', 'Syncing');
    await expect(status.locator('span')).toHaveCSS('background-color', rgb(colors.dot));
    await expectFits(page, status);
    if (viewport === VIEWPORTS[0]) {
      // Still Syncing past the heartbeat's interval: pieces keep it under way.
      await page.waitForTimeout(11_000);
      await expect(status).toHaveAttribute('data-status', 'syncing');
    }
    await page.context().close();
  }
}
