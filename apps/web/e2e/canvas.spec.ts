import { expect, test, type Page } from '@playwright/test';
import type { NewBoardObject } from '@nook/shared';

/** The canvas stage (CAN-01, CAN-08): pan, zoom, zoom controls and fit-to-content. */

interface Camera {
  x: number;
  y: number;
  zoom: number;
}

interface TestHooks {
  createObjects(objects: NewBoardObject[]): string[];
  camera(): Camera;
}

type HookedWindow = Window & { __nookTest: TestHooks };

const zoomGroup = (page: Page) => page.getByRole('group', { name: 'Zoom' });
const percent = (page: Page) => zoomGroup(page).getByRole('button', { name: /reset to 100%/ });
const zoomIn = (page: Page) => zoomGroup(page).getByRole('button', { name: 'Zoom in' });
const zoomOut = (page: Page) => zoomGroup(page).getByRole('button', { name: 'Zoom out' });
const fitButton = (page: Page) => zoomGroup(page).getByRole('button', { name: 'Fit to content' });
const board = (page: Page) => page.getByRole('main', { name: 'Board' });

const camera = (page: Page) =>
  page.evaluate(() => (window as unknown as HookedWindow).__nookTest.camera());
const seed = (page: Page, objects: NewBoardObject[]) =>
  page.evaluate(
    (list) => (window as unknown as HookedWindow).__nookTest.createObjects(list),
    objects,
  );

async function openBoard(page: Page) {
  await page.route('**/api/boards/*', (route) =>
    route.fulfill({ json: { slug: 'canvas', displayName: 'Canvas' } }),
  );
  await page.addInitScript(() => sessionStorage.setItem('nook:display-name', 'Ali'));
  await page.goto('/b/canvas');
  await expect(percent(page)).toHaveText('100%');
}

async function boardBox(page: Page) {
  const box = await board(page).boundingBox();
  if (!box) throw new Error('board not visible');
  return box;
}

/** Moves the mouse to a point on the board, relative to its top-left corner. */
async function pointAt(page: Page, x: number, y: number) {
  const box = await boardBox(page);
  await page.mouse.move(box.x + x, box.y + y);
}

const note = (x: number, y: number): NewBoardObject => ({
  type: 'sticky',
  x,
  y,
  w: 200,
  h: 200,
  rotation: 0,
  text: 'Note',
  color: 'butter',
  fontSize: 16,
});

test('ctrl+wheel (and trackpad pinch) zooms around the pointer and updates the label', async ({
  page,
}) => {
  await openBoard(page);
  await pointAt(page, 300, 200);

  await page.keyboard.down('Control');
  await page.mouse.wheel(0, -50);
  await page.keyboard.up('Control');

  await expect(percent(page)).toHaveText('128%');
  const after = await camera(page);
  // The world point under the pointer (300, 200 at 100%) stays under it.
  expect((300 - after.x) / after.zoom).toBeCloseTo(300, 6);
  expect((200 - after.y) / after.zoom).toBeCloseTo(200, 6);

  await page.keyboard.down('Control');
  for (let i = 0; i < 12; i++) await page.mouse.wheel(0, 50);
  await page.keyboard.up('Control');
  await expect(percent(page)).toHaveText('10%');
  await expect(zoomOut(page)).toHaveAttribute('aria-disabled', 'true');
});

test('a plain wheel or two-finger scroll pans without zooming', async ({ page }) => {
  await openBoard(page);
  await pointAt(page, 300, 200);
  await page.mouse.wheel(40, 120);

  await expect.poll(() => camera(page)).toEqual({ x: -40, y: -120, zoom: 1 });
  await expect(percent(page)).toHaveText('100%');
});

test('dragging pans with the middle button and with space held', async ({ page }) => {
  await openBoard(page);

  await pointAt(page, 400, 300);
  await page.mouse.down({ button: 'middle' });
  await pointAt(page, 450, 280);
  await page.mouse.up({ button: 'middle' });
  await expect.poll(() => camera(page)).toEqual({ x: 50, y: -20, zoom: 1 });

  // A plain primary drag does not pan (that is for selection, T13).
  await page.mouse.down();
  await pointAt(page, 500, 300);
  await page.mouse.up();
  await expect.poll(() => camera(page)).toEqual({ x: 50, y: -20, zoom: 1 });

  await board(page).focus();
  await page.keyboard.down('Space');
  await expect(page.locator('[style*="cursor: grab;"]')).toHaveCount(1);
  await page.mouse.down();
  await pointAt(page, 400, 400);
  await page.mouse.up();
  await page.keyboard.up('Space');
  await expect.poll(() => camera(page)).toEqual({ x: -50, y: 80, zoom: 1 });
});

test('the zoom buttons step the zoom and the label resets it to 100%', async ({ page }) => {
  await openBoard(page);
  const before = await camera(page);
  const { width, height } = await boardBox(page);
  const center = { x: width / 2, y: height / 2 };
  const worldCenter = {
    x: (center.x - before.x) / before.zoom,
    y: (center.y - before.y) / before.zoom,
  };

  await zoomIn(page).click();
  await expect(percent(page)).toHaveText('125%');
  await zoomIn(page).click();
  await expect(percent(page)).toHaveText('150%');
  const zoomed = await camera(page);
  expect((center.x - zoomed.x) / zoomed.zoom).toBeCloseTo(worldCenter.x, 6);
  expect((center.y - zoomed.y) / zoomed.zoom).toBeCloseTo(worldCenter.y, 6);

  await zoomOut(page).click();
  await zoomOut(page).click();
  await zoomOut(page).click();
  await expect(percent(page)).toHaveText('75%');

  await percent(page).click();
  await expect(percent(page)).toHaveText('100%');
  await expect(percent(page)).toBeFocused();
});

test('the zoom controls work from the keyboard', async ({ page }) => {
  await openBoard(page);

  await zoomIn(page).focus();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Space');
  await expect(percent(page)).toHaveText('150%');
  await expect(zoomIn(page)).toHaveAttribute('title', 'Zoom in');
  await expect(page.getByRole('status').filter({ hasText: 'Zoom 150%' })).toBeAttached();

  for (let i = 0; i < 4; i++) await page.keyboard.press('Enter');
  await expect(percent(page)).toHaveText('400%');
  await expect(zoomIn(page)).toHaveAttribute('aria-disabled', 'true');
  await expect(zoomIn(page)).toBeFocused();

  await board(page).focus();
  await page.keyboard.press('ControlOrMeta+0');
  await expect(percent(page)).toHaveText('100%');
});

test('fit-to-content frames every object, by button and with ⇧1', async ({ page }) => {
  await openBoard(page);
  await expect(fitButton(page)).toHaveCount(0);

  const objects = [note(-2000, -800), note(1500, 1200), note(3000, -400)];
  await seed(page, objects);
  await fitButton(page).click();

  const { width, height } = await boardBox(page);
  const fitted = await camera(page);
  expect(fitted.zoom).toBeLessThan(1);
  for (const object of objects) {
    const left = object.x * fitted.zoom + fitted.x;
    const top = object.y * fitted.zoom + fitted.y;
    expect(left).toBeGreaterThanOrEqual(0);
    expect(top).toBeGreaterThanOrEqual(0);
    expect(left + 200 * fitted.zoom).toBeLessThanOrEqual(width);
    expect(top + 200 * fitted.zoom).toBeLessThanOrEqual(height);
  }
  await expect(percent(page)).toHaveText(`${Math.round(fitted.zoom * 100)}%`);

  await percent(page).click();
  await expect(percent(page)).toHaveText('100%');
  await board(page).focus();
  await page.keyboard.press('Shift+Digit1');
  await expect.poll(() => camera(page)).toEqual(fitted);
});

test('the zoom shortcuts are ignored while typing', async ({ page }) => {
  await openBoard(page);
  await seed(page, [note(-3000, -3000), note(3000, 3000)]);
  await zoomIn(page).click();
  await expect(percent(page)).toHaveText('125%');
  const before = await camera(page);

  await page.evaluate(() => {
    const input = document.createElement('input');
    input.setAttribute('aria-label', 'Scratch');
    document.body.append(input);
  });
  const input = page.getByRole('textbox', { name: 'Scratch' });
  await input.focus();
  await page.keyboard.press('Shift+Digit1');
  await page.keyboard.press('ControlOrMeta+0');

  await expect(input).toHaveValue('!');
  await expect(percent(page)).toHaveText('125%');
  expect(await camera(page)).toEqual(before);

  // The same keys outside the input do act, so the assertions above mean something.
  await board(page).focus();
  await page.keyboard.press('ControlOrMeta+0');
  await expect(percent(page)).toHaveText('100%');
});

test('the zoom card matches the design', async ({ page }) => {
  await openBoard(page);
  await seed(page, [note(100, 100)]);
  const card = zoomGroup(page);
  await expect(fitButton(page)).toBeVisible();
  const box = await card.boundingBox();
  const viewport = page.viewportSize();
  if (!box || !viewport) throw new Error('missing layout');
  expect(viewport.width - (box.x + box.width)).toBe(24);
  expect(viewport.height - (box.y + box.height)).toBe(24);
  await expect(card).toHaveCSS('border-radius', '16px');
});
