import { expect, type Page } from '@playwright/test';
import type { BoardObject, NewBoardObject } from '@nook/shared';
import { stubGateway } from './syncStub';

/** Helpers for the selection and transform tests (#13), shared by Chromium and WebKit. */

interface TestHooks {
  createObjects(objects: NewBoardObject[]): string[];
  objects(): BoardObject[];
  selection(): string[];
}

type HookedWindow = Window & { __nookTest: TestHooks };

export const board = (page: Page) => page.getByRole('main', { name: 'Board' });

export const objects = (page: Page) =>
  page.evaluate(() => (window as unknown as HookedWindow).__nookTest.objects());

export const selection = (page: Page) =>
  page.evaluate(() => (window as unknown as HookedWindow).__nookTest.selection());

export const seed = (page: Page, list: NewBoardObject[]) =>
  page.evaluate(
    (items) => (window as unknown as HookedWindow).__nookTest.createObjects(items),
    list,
  );

export async function objectById(page: Page, id: string): Promise<BoardObject> {
  const found = (await objects(page)).find((object) => object.id === id);
  if (!found) throw new Error(`no object ${id}`);
  return found;
}

export async function openBoard(page: Page, slug = 'selection') {
  await stubGateway(page);
  await page.route('**/api/boards/*', (route) =>
    route.fulfill({ json: { slug, displayName: 'Selection' } }),
  );
  await page.addInitScript(() => sessionStorage.setItem('nook:display-name', 'Ali'));
  await page.goto(`/b/${slug}`);
  await expect(page.getByRole('toolbar', { name: 'Tools' })).toBeVisible();
}

/**
 * Board-relative coordinates to page coordinates. The camera starts at 100% with the
 * world origin at the board's top-left, so these are world coordinates too.
 */
export async function onBoard(page: Page, x: number, y: number) {
  const box = await board(page).boundingBox();
  if (!box) throw new Error('board not visible');
  return { x: box.x + x, y: box.y + y };
}

export async function click(page: Page, x: number, y: number, modifiers: 'Shift'[] = []) {
  const at = await onBoard(page, x, y);
  for (const key of modifiers) await page.keyboard.down(key);
  await page.mouse.click(at.x, at.y);
  for (const key of modifiers) await page.keyboard.up(key);
}

/** Presses at one board point, moves in steps and releases at another. */
export async function drag(page: Page, from: [number, number], to: [number, number]) {
  const start = await onBoard(page, ...from);
  const end = await onBoard(page, ...to);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(end.x, end.y, { steps: 8 });
  await page.mouse.up();
}

export const note = (x: number, y: number, extra: Partial<NewBoardObject> = {}): NewBoardObject =>
  ({
    type: 'sticky',
    x,
    y,
    w: 200,
    h: 200,
    rotation: 0,
    text: '',
    color: 'butter',
    fontSize: 16,
    ...extra,
  }) as NewBoardObject;

/** Selects a note and resizes it from its bottom-right handle; returns its id. */
export async function expectMoveAndResize(page: Page) {
  await openBoard(page);
  const [id = ''] = await seed(page, [note(200, 150)]);

  await drag(page, [300, 250], [400, 300]);
  await expect.poll(() => selection(page)).toEqual([id]);
  await expect.poll(() => objectById(page, id)).toMatchObject({ x: 300, y: 200 });

  // The bottom-right handle sits on the note's corner, now at (500, 400).
  await drag(page, [500, 400], [560, 440]);
  const resized = await objectById(page, id);
  if (resized.type !== 'sticky') throw new Error('not a note');
  // The opposite corner stays put.
  expect(resized.x).toBeCloseTo(300, 6);
  expect(resized.y).toBeCloseTo(200, 6);
  expect(resized.rotation).toBeCloseTo(0, 6);
  expect(resized.w).toBeCloseTo(260, 0);
  expect(resized.h).toBeCloseTo(240, 0);
  return id;
}
