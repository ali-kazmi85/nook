import { expect, type Page } from '@playwright/test';
import type { BoardObject, NewBoardObject } from '@nook/shared';
import { stubGateway } from './syncStub';

/** Helpers for the empty-board tests (#18), shared by Chromium and WebKit. */

interface TestHooks {
  createObjects(objects: NewBoardObject[]): string[];
  objects(): BoardObject[];
}
type HookedWindow = Window & { __nookTest: TestHooks; __emptyStateSeen: boolean };

export const board = (page: Page) => page.getByRole('main', { name: 'Board' });
export const emptyState = (page: Page) =>
  board(page).getByRole('region', { name: 'A fresh nook.' });
export const card = (page: Page, name: string) =>
  emptyState(page).getByRole('button', { name, exact: true });
export const railButton = (page: Page, name: string) =>
  page.getByRole('toolbar', { name: 'Tools' }).getByRole('button', { name, exact: true });

export const objects = (page: Page) =>
  page.evaluate(() => (window as unknown as HookedWindow).__nookTest.objects());
export const seed = (page: Page, list: NewBoardObject[]) =>
  page.evaluate(
    (items) => (window as unknown as HookedWindow).__nookTest.createObjects(items),
    list,
  );
/** Whether the empty state was ever in the page since it loaded. */
export const emptyStateSeen = (page: Page) =>
  page.evaluate(() => (window as unknown as HookedWindow).__emptyStateSeen);

/**
 * Before the page loads: records whether the empty state ever shows, so a test can
 * tell it never flashed while the board loaded.
 */
export async function watchEmptyState(page: Page) {
  await page.addInitScript(() => {
    Object.assign(window, { __emptyStateSeen: false });
    new MutationObserver(() => {
      if (document.querySelector('#empty-board-title')) {
        Object.assign(window, { __emptyStateSeen: true });
      }
    }).observe(document, { subtree: true, childList: true });
  });
}

/** Opens a board (API mocked, gateway stubbed) as someone who already joined. */
export async function openBoard(page: Page, slug = 'design-sync') {
  await stubGateway(page);
  await page.route('**/api/boards/*', (route) =>
    route.fulfill({ json: { slug, displayName: slug } }),
  );
  await page.addInitScript(() => sessionStorage.setItem('nook:display-name', 'Ali'));
  await page.goto(`/b/${slug}`);
  await expect(railButton(page, 'Select')).toBeVisible();
}
