import { randomUUID } from 'node:crypto';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { stubGateway } from './syncStub';

/** The board route (PRD 3.3, 3.4, WB-05): join card, board metadata and the top bar. */

const isLocalDb = (url: string | undefined) =>
  !!url && ['localhost', '127.0.0.1'].includes(new URL(url).hostname);
const hasDb = isLocalDb(process.env.DATABASE_URL) || Boolean(process.env.CI);

const joinCard = (page: Page) => page.getByRole('dialog', { name: /You’re joining/ });
const yourName = (page: Page) => page.getByRole('textbox', { name: 'Your name' });
const enter = (page: Page) => page.getByRole('button', { name: 'Enter the nook' });
const boardTitle = (page: Page) => page.getByRole('banner').getByRole('heading', { level: 1 });
const toasts = (page: Page) => page.getByRole('region', { name: 'Notifications' });

/** Serves `GET /api/boards/:slug` with the given board, or the given status. */
async function mockLookup(page: Page, response: { displayName: string } | { status: number }) {
  await stubGateway(page);
  await page.route('**/api/boards/*', (route) => {
    const slug = decodeURIComponent(new URL(route.request().url()).pathname.split('/').pop() ?? '');
    return 'status' in response
      ? route.fulfill({
          status: response.status,
          json: { error: { code: 'unavailable', message: 'Unavailable' } },
        })
      : route.fulfill({ json: { slug, displayName: response.displayName } });
  });
}

/** Opens a board as someone who already joined in this tab. */
async function openAsJoined(page: Page, path: string, name = 'Ali') {
  await page.addInitScript((n) => sessionStorage.setItem('nook:display-name', n), name);
  await page.goto(path);
}

test.describe('with the real API', () => {
  test.skip(!hasDb, 'needs a local, migrated DATABASE_URL (CI provides one)');

  test('a fresh visitor sees the join card, then the board with its title (WB-05)', async ({
    browser,
  }) => {
    const id = randomUUID().slice(0, 8);
    const creator = await browser.newContext();
    await creator.request.post('/api/boards', { data: { name: `Design Sync ${id}` } });

    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(`/b/design-sync-${id}`);

    await expect(joinCard(page)).toBeVisible();
    await expect(yourName(page)).toBeFocused();
    await expect(yourName(page)).toHaveValue('');

    await yourName(page).fill('Sara');
    await enter(page).click();

    await expect(joinCard(page)).toBeHidden();
    await expect(page.getByRole('main', { name: 'Board' })).toBeFocused();
    await expect(boardTitle(page)).toHaveText(`Design Sync ${id}`);
    await expect(page).toHaveURL(`/b/design-sync-${id}`);
    await expect(page.getByRole('group', { name: 'Just you so far: Sara' })).toBeVisible();
    const stored = await page.evaluate(() => ({
      name: sessionStorage.getItem('nook:display-name'),
      participant: sessionStorage.getItem('nook:participant-id'),
    }));
    expect(stored.name).toBe('Sara');
    expect(stored.participant).toMatch(/^[\w-]{21}$/);
    await Promise.all([creator.close(), context.close()]);
  });

  test('a board that does not exist yet can be created from its link', async ({ browser }) => {
    const id = randomUUID().slice(0, 8);
    const alice = await browser.newContext();
    const bob = await browser.newContext();
    const [alicePage, bobPage] = await Promise.all([alice.newPage(), bob.newPage()]);

    await openAsJoined(alicePage, `/b/fresh-${id}`, 'Alice');
    await expect(
      alicePage.getByRole('heading', { name: 'This nook doesn’t exist yet.' }),
    ).toBeVisible();
    await expect(
      alicePage.getByText(`Nobody has opened fresh-${id} yet. Create it?`),
    ).toBeVisible();
    await alicePage.getByRole('button', { name: 'Create it' }).click();

    await expect(boardTitle(alicePage)).toHaveText(`fresh-${id}`);
    await expect(
      alicePage.getByRole('heading', { name: 'This nook doesn’t exist yet.' }),
    ).toBeHidden();

    await openAsJoined(bobPage, `/b/fresh-${id}`, 'Bob');
    await expect(boardTitle(bobPage)).toHaveText(`fresh-${id}`);
    await expect(
      bobPage.getByRole('heading', { name: 'This nook doesn’t exist yet.' }),
    ).toBeHidden();
    await Promise.all([alice.close(), bob.close()]);
  });
});

test('opening a board link never creates the board by itself', async ({ page }) => {
  const posts: string[] = [];
  page.on('request', (req) => {
    if (req.method() === 'POST') posts.push(req.url());
  });
  await mockLookup(page, { status: 404 });
  await openAsJoined(page, '/b/not-yet');

  await expect(page.getByRole('heading', { name: 'This nook doesn’t exist yet.' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Back to start' })).toHaveAttribute('href', '/');
  expect(posts).toEqual([]);
});

test('creating a missing board shows a toast when it fails', async ({ page }) => {
  await mockLookup(page, { status: 404 });
  await page.route('**/api/boards', (route) =>
    route.fulfill({
      status: 429,
      headers: { 'Retry-After': '60' },
      json: { error: { code: 'rate_limited', message: 'Too many boards created' } },
    }),
  );
  await openAsJoined(page, '/b/busy');

  await page.getByRole('button', { name: 'Create it' }).click();

  await expect(toasts(page).getByRole('alert')).toHaveText(
    'Too many tries right now. Try again in 1 minute.',
  );
  await expect(page.getByRole('button', { name: 'Create it' })).not.toHaveAttribute(
    'aria-disabled',
  );
});

test('the join card prefills the last name used and validates it', async ({ page }) => {
  await mockLookup(page, { displayName: 'Retro' });
  await page.addInitScript(() => localStorage.setItem('nook:display-name', 'Omar'));
  await page.goto('/b/retro');

  await expect(joinCard(page)).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Retro', level: 1 }).first()).toBeVisible();
  await expect(yourName(page)).toHaveValue('Omar');

  await yourName(page).fill('   ');
  await yourName(page).press('Enter');
  await expect(yourName(page)).toHaveAttribute('aria-invalid', 'true');
  await expect(yourName(page)).toHaveAccessibleDescription(
    'Enter your name so others know who you are.',
  );
  await expect(joinCard(page)).toBeVisible();

  await yourName(page).fill('Omar');
  await enter(page).click();
  await expect(joinCard(page)).toBeHidden();
  await expect(page.getByRole('main', { name: 'Board' })).toBeFocused();
  await expect(boardTitle(page)).toHaveText('Retro');
  expect(await page.evaluate(() => localStorage.getItem('nook:display-name'))).toBe('Omar');
});

test('the board behind the join card is blurred and out of reach', async ({ page }) => {
  await mockLookup(page, { displayName: 'Retro' });
  await page.goto('/b/retro');

  await expect(joinCard(page)).toBeVisible();
  const copyLink = page.getByRole('button', { name: 'Copy link' });
  expect(await copyLink.evaluate((el) => el.closest('[inert]') !== null)).toBe(true);
  expect(
    await copyLink.evaluate((el) => getComputedStyle(el.closest('[inert]') ?? el).filter),
  ).toMatch(/blur/);
  for (let i = 0; i < 4; i++) {
    await page.keyboard.press('Tab');
    const focusInBoard = await page.evaluate(
      () => document.activeElement?.closest('[inert]') != null,
    );
    expect(focusInBoard).toBe(false);
  }
});

test('a name already given in this tab skips the join card', async ({ page }) => {
  await mockLookup(page, { displayName: 'Design Sync' });
  await openAsJoined(page, '/b/design-sync', 'Lena');

  await expect(boardTitle(page)).toHaveText('Design Sync');
  await expect(joinCard(page)).toHaveCount(0);
  await expect(page.getByRole('group', { name: 'Just you so far: Lena' })).toBeVisible();
});

test('the top bar shows the brand, sharing note and export placeholder', async ({ page }) => {
  await mockLookup(page, { displayName: 'design-sync' });
  await openAsJoined(page, '/b/design-sync');

  const bar = page.getByRole('banner');
  await expect(bar.getByRole('link', { name: 'nook' })).toHaveAttribute('href', '/');
  await expect(boardTitle(page)).toHaveText('design-sync');
  await expect(boardTitle(page)).toHaveCSS('font-family', /Fraunces/);
  await expect(bar.getByRole('button', { name: 'Copy link' })).toBeVisible();
  await expect(bar.getByText('Open to anyone with the name')).toBeVisible();
  await expect(bar.getByRole('button', { name: 'Export' })).toBeDisabled();
});

test('Copy link puts the full board URL on the clipboard', async ({ page, context, baseURL }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await mockLookup(page, { displayName: 'हिन्दी टीम' });
  await openAsJoined(page, '/b/हिन्दी-टीम');

  await page.getByRole('banner').getByRole('button', { name: 'Copy link' }).click();

  await expect(toasts(page).getByRole('status')).toHaveText('Link copied');
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(copied).toBe(`${baseURL}/b/${encodeURIComponent('हिन्दी-टीम')}`);
});

test('a non-canonical board address is replaced by the canonical one', async ({ page }) => {
  await mockLookup(page, { displayName: 'Design Sync' });
  await page.goto('/');
  await openAsJoined(page, '/b/Design%20%20SYNC');

  await expect(page).toHaveURL('/b/design-sync');
  await expect(boardTitle(page)).toHaveText('Design Sync');
  await page.goBack();
  await expect(page).toHaveURL('/');
});

test('an unknown path goes to the landing page', async ({ page }) => {
  await page.goto('/nowhere?x=1');

  await expect(page).toHaveURL('/?x=1');
  await expect(page.getByRole('heading', { name: /One name/ })).toBeVisible();
});

test('a failed lookup can be retried', async ({ page }) => {
  let calls = 0;
  await stubGateway(page);
  await page.route('**/api/boards/*', (route) =>
    ++calls === 1
      ? route.fulfill({ status: 503, json: { error: { code: 'unavailable', message: 'Down' } } })
      : route.fulfill({ json: { slug: 'retro', displayName: 'Retro' } }),
  );
  await openAsJoined(page, '/b/retro');

  await expect(page.getByRole('heading', { name: 'Couldn’t open this nook.' })).toBeVisible();
  await expect(
    page.getByText("Couldn't reach nook. Check your connection and try again."),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Try again' }).click();

  await expect(boardTitle(page)).toHaveText('Retro');
  await expect(page.getByRole('heading', { name: 'Couldn’t open this nook.' })).toBeHidden();
});

test('fits a 375 px wide screen', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await mockLookup(page, { displayName: 'A rather long board name for a phone' });
  await page.goto('/b/a-rather-long-board-name-for-a-phone');

  await expect(joinCard(page)).toBeVisible();
  await yourName(page).fill('Ali');
  await enter(page).click();
  await expect(page.getByRole('banner').getByRole('button', { name: 'Copy link' })).toBeVisible();
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBe(0);
});

test('has no detectable accessibility violations', async ({ page }) => {
  await mockLookup(page, { displayName: 'Retro' });
  await page.goto('/b/retro');
  await expect(joinCard(page)).toBeVisible();
  const withCard = await new AxeBuilder({ page }).analyze();
  expect(withCard.violations.map((v) => `${v.id}: ${v.help}`)).toEqual([]);

  await yourName(page).fill('Ali');
  await enter(page).click();
  await expect(boardTitle(page)).toHaveText('Retro');
  const onBoard = await new AxeBuilder({ page }).analyze();
  expect(onBoard.violations.map((v) => `${v.id}: ${v.help}`)).toEqual([]);

  await page.unrouteAll();
  await mockLookup(page, { status: 404 });
  await page.reload();
  await expect(page.getByRole('heading', { name: 'This nook doesn’t exist yet.' })).toBeVisible();
  const missing = await new AxeBuilder({ page }).analyze();
  expect(missing.violations.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
});
