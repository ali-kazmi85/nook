import { expect, test, type Page } from '@playwright/test';
import { stubGateway } from './syncStub';

/**
 * WebKit smoke for Safari's pinch events. Playwright can't drive a real trackpad or
 * iPad pinch, so these dispatch the events Safari sends (gesture*, touch pointers,
 * ctrl+wheel), interleaved, and check that the pinch zooms once around its anchor.
 */

interface Camera {
  x: number;
  y: number;
  zoom: number;
}

const percent = (page: Page) =>
  page.getByRole('group', { name: 'Zoom' }).getByRole('button', { name: /reset to 100%/ });

const camera = (page: Page) =>
  page.evaluate(() =>
    (window as unknown as { __nookTest: { camera(): Camera } }).__nookTest.camera(),
  );

async function openBoard(page: Page) {
  await stubGateway(page);
  await page.route('**/api/boards/*', (route) =>
    route.fulfill({ json: { slug: 'safari', displayName: 'Safari' } }),
  );
  await page.addInitScript(() => sessionStorage.setItem('nook:display-name', 'Ali'));
  await page.goto('/b/safari');
  await expect(percent(page)).toHaveText('100%');
}

test('an iPad touch pinch (pointer and gesture events together) zooms once', async ({ page }) => {
  await openBoard(page);

  await page.evaluate(() => {
    const canvas = document.querySelector('main[aria-label="Board"] > div');
    if (!canvas) throw new Error('no canvas');
    const rect = canvas.getBoundingClientRect();
    const mid = { x: rect.left + 400, y: rect.top + 300 };
    const pointer = (type: string, id: number, x: number) =>
      canvas.dispatchEvent(
        new PointerEvent(type, {
          pointerId: id,
          pointerType: 'touch',
          isPrimary: id === 1,
          clientX: x,
          clientY: mid.y,
          bubbles: true,
          cancelable: true,
        }),
      );
    const gesture = (type: string, scale: number) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.assign(event, { scale, clientX: mid.x, clientY: mid.y });
      canvas.dispatchEvent(event);
    };
    pointer('pointerdown', 1, mid.x - 50);
    pointer('pointerdown', 2, mid.x + 50);
    gesture('gesturestart', 1);
    for (const spread of [120, 140, 160, 180, 200]) {
      pointer('pointermove', 1, mid.x - spread / 2);
      gesture('gesturechange', spread / 100);
      pointer('pointermove', 2, mid.x + spread / 2);
      gesture('gesturechange', spread / 100);
    }
    pointer('pointerup', 1, mid.x - 100);
    pointer('pointerup', 2, mid.x + 100);
    gesture('gesturechange', 2);
    gesture('gestureend', 2);
  });

  await expect(percent(page)).toHaveText('200%');
  const after = await camera(page);
  // The world point under the pinch midpoint (400, 300 at 100%) stays under it.
  expect((400 - after.x) / after.zoom).toBeCloseTo(400, 6);
  expect((300 - after.y) / after.zoom).toBeCloseTo(300, 6);
});

test('a Mac trackpad pinch (gesture events and ctrl+wheel together) zooms once', async ({
  page,
}) => {
  await openBoard(page);

  await page.evaluate(() => {
    const canvas = document.querySelector('main[aria-label="Board"] > div');
    if (!canvas) throw new Error('no canvas');
    const rect = canvas.getBoundingClientRect();
    const at = { clientX: rect.left + 500, clientY: rect.top + 200 };
    const gesture = (type: string, scale: number) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.assign(event, { scale, ...at });
      canvas.dispatchEvent(event);
    };
    const ctrlWheel = () =>
      canvas.dispatchEvent(
        new WheelEvent('wheel', {
          deltaY: -10,
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
          ...at,
        }),
      );
    gesture('gesturestart', 1);
    for (const scale of [1.1, 1.2, 1.3, 1.4, 1.5]) {
      ctrlWheel();
      gesture('gesturechange', scale);
    }
    gesture('gestureend', 1.5);
  });

  await expect(percent(page)).toHaveText('150%');
  const after = await camera(page);
  expect((500 - after.x) / after.zoom).toBeCloseTo(500, 6);
  expect((200 - after.y) / after.zoom).toBeCloseTo(200, 6);
});

test('ctrl+wheel and the zoom buttons work in WebKit', async ({ page }) => {
  await openBoard(page);
  const box = await page.getByRole('main', { name: 'Board' }).boundingBox();
  if (!box) throw new Error('board not visible');
  await page.mouse.move(box.x + 300, box.y + 200);
  await page.keyboard.down('Control');
  await page.mouse.wheel(0, -50);
  await page.keyboard.up('Control');
  await expect(percent(page)).toHaveText('128%');

  await page.getByRole('button', { name: 'Zoom in' }).click();
  await expect(percent(page)).toHaveText('150%');
  await percent(page).click();
  await expect(percent(page)).toHaveText('100%');
});
