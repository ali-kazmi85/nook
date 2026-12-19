import { expect, test, type Page } from '@playwright/test';
import { stubGateway } from './syncStub';

/**
 * Entering a board from the landing page hands the board page the board `POST
 * /api/boards` returned, so it isn't looked up again (#61). Anything else that opens a
 * board (reload, a link, back and forward) still looks it up.
 */

const boardName = (page: Page) => page.getByRole('textbox', { name: 'Board name' });
const yourName = (page: Page) => page.getByRole('textbox', { name: 'Your name' });
const enter = (page: Page) => page.getByRole('button', { name: 'Enter the nook' });
const boardTitle = (page: Page) => page.getByRole('banner').getByRole('heading', { level: 1 });
const pill = (page: Page) => page.getByRole('banner').getByRole('status');

/**
 * Serves the boards API: every POST resolves to the board as typed, every lookup to the
 * board under `lookupName`, so the title shows which request it came from. Returns the
 * paths of the lookups the page sent.
 */
async function mockBoards(page: Page, lookupName: string): Promise<string[]> {
  await stubGateway(page);
  const lookups: string[] = [];
  await page.route('**/api/boards', (route) => {
    const { name } = route.request().postDataJSON() as { name: string };
    return route.fulfill({
      status: 201,
      json: { slug: name.toLowerCase().replace(/\s+/g, '-'), displayName: name, created: true },
    });
  });
  await page.route('**/api/boards/*', (route) => {
    const url = new URL(route.request().url());
    lookups.push(decodeURIComponent(url.pathname));
    const slug = decodeURIComponent(url.pathname.split('/').pop() ?? '');
    return route.fulfill({ json: { slug, displayName: lookupName } });
  });
  return lookups;
}

async function enterFromLanding(page: Page, name: string) {
  await boardName(page).fill(name);
  await yourName(page).fill('Ali');
  await enter(page).click();
}

test('entering from the landing page opens the board without looking it up again', async ({
  page,
}) => {
  const lookups = await mockBoards(page, 'Looked up');
  const posts: string[] = [];
  page.on('request', (req) => {
    const { pathname } = new URL(req.url());
    if (req.method() === 'POST' && pathname.startsWith('/api/boards')) posts.push(pathname);
  });
  await page.goto('/');

  await enterFromLanding(page, 'Design Sync');

  await expect(page).toHaveURL('/b/design-sync');
  await expect(boardTitle(page)).toHaveText('Design Sync');
  await expect(pill(page)).toHaveText('Live');
  await expect(page.getByRole('toolbar', { name: 'Tools' })).toBeVisible();
  expect(posts).toEqual(['/api/boards']);
  expect(lookups).toEqual([]);
  // The board went through memory only: not history state, nor storage.
  const kept = await page.evaluate(() => ({
    state: window.history.state as unknown,
    stored: [...Object.values({ ...localStorage }), ...Object.values({ ...sessionStorage })].filter(
      (value) => value.includes('design-sync') || value.includes('Design Sync'),
    ),
  }));
  expect(kept).toEqual({ state: null, stored: [] });

  // A reload starts from nothing, so it looks the board up.
  await page.reload();
  await expect(boardTitle(page)).toHaveText('Looked up');
  expect(lookups).toEqual(['/api/boards/design-sync']);

  // So does opening a link, to this board or another.
  await page.goto('/b/retro');
  await expect(boardTitle(page)).toHaveText('Looked up');
  expect(lookups).toEqual(['/api/boards/design-sync', '/api/boards/retro']);
});

test('back and forward look the board up; entering again from the landing page does not', async ({
  page,
}) => {
  const lookups = await mockBoards(page, 'Looked up');
  await page.goto('/');
  await enterFromLanding(page, 'Design Sync');
  await expect(boardTitle(page)).toHaveText('Design Sync');

  await page.goBack();
  await expect(page).toHaveURL('/');
  await expect(enter(page)).toBeVisible();
  await page.goForward();
  await expect(page).toHaveURL('/b/design-sync');
  await expect(boardTitle(page)).toHaveText('Looked up');
  expect(lookups).toEqual(['/api/boards/design-sync']);

  await page.goBack();
  await enterFromLanding(page, 'Design Sync');
  await expect(page).toHaveURL('/b/design-sync');
  await expect(boardTitle(page)).toHaveText('Design Sync');
  await expect(pill(page)).toHaveText('Live');
  expect(lookups).toEqual(['/api/boards/design-sync']);
});

test('going back before the board opens drops the handed-off board', async ({ page }) => {
  const lookups = await mockBoards(page, 'Looked up');
  // Hold the board's code, so the page is still loading it when the visitor goes back.
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route(/\/assets\/BoardPage-[^/]+\.js$/, async (route) => {
    await held;
    await route.continue();
  });
  await page.goto('/');

  await enterFromLanding(page, 'Design Sync');
  await expect(page).toHaveURL('/b/design-sync');
  await page.goBack();
  await expect(page).toHaveURL('/');
  release();
  await page.goForward();

  await expect(boardTitle(page)).toHaveText('Looked up');
  expect(lookups).toEqual(['/api/boards/design-sync']);
});
