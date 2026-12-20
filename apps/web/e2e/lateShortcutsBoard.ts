import { expect, type Page } from '@playwright/test';
import type { Camera } from '../src/canvas/camera';
import {
  expectPressedWhileHeld,
  holdReactWorkOnceShown,
  holdReactWorkWhen,
  RAIL,
} from './lateEffects';
import { board, drag, note, seed, selection } from './selectionBoard';
import { stubGateway } from './syncStub';

/**
 * Keys pressed in the gap between a render reaching the screen and its passive effects
 * (issue 261): the board's window keydown listeners attach, and read their latest
 * props, at commit. Shared by Chromium and WebKit.
 */

type LateWindow = Window & {
  __nookTest: { camera(): Camera };
  /** Keys whose keydown the page prevented, as seen once the event was handled. */
  __nookPrevented: string[];
};

const BOARD = 'main[aria-label="Board"]';
const INITIAL = { x: 0, y: 0, zoom: 1 };

const camera = (page: Page) =>
  page.evaluate(() => (window as unknown as LateWindow).__nookTest.camera());

/**
 * Opens a board whose metadata (and so the rail, and every listener gated on the board
 * being open) arrives only when the returned `open` is called, so a test can put
 * objects on it and focus it first. React's work is held as `holdWhen` says.
 */
async function loadBoard(page: Page, holdWhen: string | null) {
  await holdReactWorkWhen(page, holdWhen);
  await stubGateway(page);
  let release = () => {};
  const metadata = new Promise<void>((resolve) => (release = resolve));
  await page.route('**/api/boards/*', async (route) => {
    await metadata;
    await route.fulfill({ json: { slug: 'late', displayName: 'Late' } });
  });
  await page.addInitScript(() => {
    sessionStorage.setItem('nook:display-name', 'Ali');
    const win = window as unknown as LateWindow;
    win.__nookPrevented = [];
    // Registered before the app's listeners; it reads the outcome after all of them ran.
    window.addEventListener('keydown', (event) =>
      setTimeout(() => {
        if (event.defaultPrevented) win.__nookPrevented.push(event.key);
      }),
    );
  });
  await page.goto('/b/late');
  await expect(board(page)).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => typeof (window as unknown as LateWindow).__nookTest))
    .toBe('object');
  return async () => {
    release();
    await expect(page.locator(RAIL)).toBeVisible();
  };
}

/** ⌘Z the moment the rail shows is the board's undo shortcut (its default is prevented). */
export async function expectUndoKeyAtOpen(page: Page) {
  const open = await loadBoard(page, RAIL);
  await board(page).focus();
  await open();
  await page.keyboard.press('ControlOrMeta+z');
  await expectPressedWhileHeld(page, 'z');
  await expect
    .poll(() => page.evaluate(() => (window as unknown as LateWindow).__nookPrevented))
    .toEqual(['z']);
}

/** ⌘A on the board the moment the rail shows selects what was already on it. */
export async function expectSelectAllAtOpen(page: Page) {
  const open = await loadBoard(page, RAIL);
  const ids = await seed(page, [note(100, 100), note(400, 100)]);
  await board(page).focus();
  await open();
  expect(await selection(page)).toEqual([]);
  await page.keyboard.press('ControlOrMeta+a');
  await expectPressedWhileHeld(page, 'a');
  await expect.poll(() => selection(page)).toEqual(ids);
}

/** Shift+1 the moment the rail shows fits the content: a far note comes into view. */
export async function expectFitAtOpen(page: Page) {
  const open = await loadBoard(page, RAIL);
  await seed(page, [note(3000, 2000)]);
  await board(page).focus();
  await open();
  expect(await camera(page)).toEqual(INITIAL);
  await page.keyboard.press('Shift+Digit1');
  await expectPressedWhileHeld(page, '!');
  await expect.poll(() => camera(page)).not.toEqual(INITIAL);
}

/**
 * Shift+1 right after the window narrows, before that render's passive effects, fits
 * the content to the new width: a zoom below the one that fit the old width.
 */
export async function expectFitAfterResize(page: Page) {
  const open = await loadBoard(page, null);
  await seed(page, [note(0, 0, { w: 2000, h: 200 })]);
  await open();
  await board(page).focus();
  await page.keyboard.press('Shift+Digit1');
  await expect.poll(() => camera(page)).not.toEqual(INITIAL);
  const before = await camera(page);
  const viewport = page.viewportSize();
  if (!viewport) throw new Error('no viewport');
  const width = viewport.width - 400;
  // The canvas takes the new width (in CSS pixels) in the render the resize causes.
  const resized = `${BOARD} canvas[style*="width: ${width}px"]`;
  await holdReactWorkOnceShown(page, resized);
  await page.setViewportSize({ width, height: viewport.height });
  await expect(page.locator(resized).first()).toBeAttached();
  await page.keyboard.press('Shift+Digit1');
  // Only this second press: the first came before the hold was armed.
  await expectPressedWhileHeld(page, '!');
  await expect.poll(async () => (await camera(page)).zoom).toBeLessThan(before.zoom);
}

/** Escape on a top-bar button the moment the board mounts hands focus to the board. */
export async function expectEscapeAtMount(page: Page) {
  await loadBoard(page, BOARD);
  const copy = page.getByRole('button', { name: 'Copy link' });
  await copy.focus();
  await expect(copy).toBeFocused();
  await page.keyboard.press('Escape');
  await expectPressedWhileHeld(page, 'Escape');
  await expect(board(page)).toBeFocused();
}

/** Space held the moment the board mounts makes a drag pan. */
export async function expectSpacePanAtMount(page: Page) {
  await loadBoard(page, BOARD);
  expect(await camera(page)).toEqual(INITIAL);
  await page.keyboard.down('Space');
  await expectPressedWhileHeld(page, ' ');
  await drag(page, [300, 300], [400, 350]);
  await page.keyboard.up('Space');
  await expect.poll(() => camera(page)).toEqual({ x: 100, y: 50, zoom: 1 });
}
