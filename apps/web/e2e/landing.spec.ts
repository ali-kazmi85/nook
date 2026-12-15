import { randomUUID } from 'node:crypto';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page, type Route } from '@playwright/test';

/** The landing page (PRD 3.1, 01-landing.png): name a board, enter it. */

const isLocalDb = (url: string | undefined) =>
  !!url && ['localhost', '127.0.0.1'].includes(new URL(url).hostname);
const hasDb = isLocalDb(process.env.DATABASE_URL) || Boolean(process.env.CI);

const boardName = (page: Page) => page.getByRole('textbox', { name: 'Board name' });
const yourName = (page: Page) => page.getByRole('textbox', { name: 'Your name' });
const enter = (page: Page) => page.getByRole('button', { name: /Enter the nook|Opening/ });
const toasts = (page: Page) => page.getByRole('region', { name: 'Notifications' });

/** Records every POST /api/boards the page sends. */
function trackBoardPosts(page: Page): string[] {
  const posts: string[] = [];
  page.on('request', (req) => {
    if (req.method() === 'POST' && new URL(req.url()).pathname === '/api/boards') {
      posts.push(req.postData() ?? '');
    }
  });
  return posts;
}

function fulfillBoard(route: Route, slug: string) {
  return route.fulfill({
    status: 201,
    json: { slug, displayName: slug, created: true },
  });
}

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
});

test('shows the brand, tagline and the open-board explanation', async ({ page }) => {
  await expect(page).toHaveTitle(/nook/i);
  await expect(page.getByRole('link', { name: 'nook' })).toBeVisible();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(
    'One name. One space. Everyone together.',
  );
  await expect(page.getByText('A shared whiteboard. No sign-up.')).toBeVisible();
  await expect(
    page.getByText(
      'New name, new board. Existing name, you join it. Anyone who knows the name can view and edit, so pick something hard to guess for private work.',
    ),
  ).toBeVisible();
  await expect(page.getByRole('img', { name: /A shared board/ })).toBeVisible();
});

test('header links jump to the sections below the fold', async ({ page }) => {
  await page.getByRole('link', { name: 'How it works' }).click();
  await expect(page).toHaveURL(/#how-it-works$/);
  await expect(page.getByRole('heading', { name: 'How it works' })).toBeInViewport();

  await page.getByRole('link', { name: 'About open boards' }).click();
  await expect(page).toHaveURL(/#open-boards$/);
  await expect(page.getByRole('heading', { name: 'About open boards' })).toBeInViewport();
});

test('the helper previews the board address live with the real host', async ({ page }) => {
  const host = new URL(page.url()).host;
  await boardName(page).fill('  Design   Sync ');
  await expect(boardName(page)).toHaveAccessibleDescription(`Opens ${host}/b/design-sync`);

  await boardName(page).fill('हिन्दी टीम');
  await expect(boardName(page)).toHaveAccessibleDescription(`Opens ${host}/b/हिन्दी-टीम`);
});

test.describe('with the real API', () => {
  test.skip(!hasDb, 'needs a local, migrated DATABASE_URL (CI provides one)');

  test('entering a new name redirects to /b/<slug> (AC-01)', async ({ page }) => {
    const id = randomUUID().slice(0, 8);
    await boardName(page).fill(`Design Sync ${id}`);
    await yourName(page).fill('Ali');
    await enter(page).click();

    await expect(page).toHaveURL(`/b/design-sync-${id}`);
    await expect(page.getByRole('heading', { name: `Design Sync ${id}` })).toBeVisible();
    const stored = await page.evaluate(() => [
      sessionStorage.getItem('nook:display-name'),
      localStorage.getItem('nook:display-name'),
    ]);
    expect(stored).toEqual(['Ali', 'Ali']);
  });

  test('two people typing the same name land on the same board', async ({ browser }) => {
    const id = randomUUID().slice(0, 8);
    const people = await Promise.all([browser.newContext(), browser.newContext()]);
    const [alice, bob] = await Promise.all(people.map((ctx) => ctx.newPage()));
    if (!alice || !bob) throw new Error('missing page');

    for (const [page, name, typed] of [
      [alice, 'Alice', `Team Room ${id}`],
      [bob, 'Bob', `  team   ROOM ${id}`],
    ] as const) {
      await page.goto('/');
      await boardName(page).fill(typed);
      await yourName(page).fill(name);
      await boardName(page).press('Enter');
      await expect(page).toHaveURL(`/b/team-room-${id}`);
    }
    await Promise.all(people.map((ctx) => ctx.close()));
  });
});

test('the Enter key submits the form', async ({ page }) => {
  const posts = trackBoardPosts(page);
  await page.route('/api/boards', (route) => fulfillBoard(route, 'retro'));

  await boardName(page).fill('Retro');
  await yourName(page).fill('Sara');
  await yourName(page).press('Enter');

  await expect(page).toHaveURL('/b/retro');
  expect(posts).toEqual([JSON.stringify({ name: 'Retro' })]);
});

test('empty inputs show inline errors and do not submit', async ({ page }) => {
  const posts = trackBoardPosts(page);
  await page.evaluate(() => localStorage.clear());
  await page.reload();

  await enter(page).click();

  await expect(boardName(page)).toHaveAttribute('aria-invalid', 'true');
  await expect(boardName(page)).toHaveAccessibleDescription(/^Enter a board name\./);
  await expect(yourName(page)).toHaveAttribute('aria-invalid', 'true');
  await expect(yourName(page)).toHaveAccessibleDescription(
    'Enter your name so others know who you are.',
  );
  await expect(boardName(page)).toBeFocused();
  await expect(page).toHaveURL('/');
  expect(posts).toEqual([]);
});

test('an invalid board name shows an inline error and does not submit', async ({ page }) => {
  const posts = trackBoardPosts(page);
  await boardName(page).fill('!!!');
  await yourName(page).fill('Ali');
  await boardName(page).press('Enter');

  await expect(page.getByText('Board names need at least one letter or number.')).toBeVisible();
  await expect(boardName(page)).toBeFocused();

  await boardName(page).fill('a'.repeat(61));
  await expect(page.getByText('Board names can be up to 60 characters.')).toBeVisible();

  await boardName(page).fill('Fixed');
  await expect(boardName(page)).not.toHaveAttribute('aria-invalid');
  expect(posts).toEqual([]);
});

test('a missing display name focuses the name field', async ({ page }) => {
  const posts = trackBoardPosts(page);
  await yourName(page).fill('');
  await boardName(page).fill('Retro');
  await boardName(page).press('Enter');

  await expect(yourName(page)).toBeFocused();
  await expect(yourName(page)).toHaveAttribute('aria-invalid', 'true');
  expect(posts).toEqual([]);
});

test('shows a loading state and ignores repeat submits', async ({ page }) => {
  const posts = trackBoardPosts(page);
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route('/api/boards', async (route) => {
    await held;
    await fulfillBoard(route, 'slow-board');
  });

  await boardName(page).fill('Slow board');
  await yourName(page).fill('Ali');
  await enter(page).click();

  await expect(enter(page)).toHaveText('Opening the nook…');
  await expect(enter(page)).toHaveAttribute('aria-disabled', 'true');
  await expect(page.getByRole('status').filter({ hasText: 'Opening the board…' })).toHaveCount(1);
  await yourName(page).press('Enter');
  release();

  await expect(page).toHaveURL('/b/slow-board');
  expect(posts).toHaveLength(1);
});

test('rate limiting shows an error toast and keeps the form', async ({ page }) => {
  await page.route('/api/boards', (route) =>
    route.fulfill({
      status: 429,
      headers: { 'Retry-After': '60' },
      json: { error: { code: 'rate_limited', message: 'Too many boards created' } },
    }),
  );

  await boardName(page).fill('Busy');
  await yourName(page).fill('Ali');
  await enter(page).click();

  await expect(toasts(page).getByRole('alert')).toHaveText(
    'Too many tries right now. Try again in 1 minute.',
  );
  await expect(page).toHaveURL('/');
  await expect(enter(page)).toHaveText('Enter the nook');
  await expect(enter(page)).not.toHaveAttribute('aria-disabled');
  await expect(boardName(page)).toHaveValue('Busy');
});

test('an unavailable API shows an error toast', async ({ page }) => {
  await page.route('/api/boards', (route) =>
    route.fulfill({
      status: 503,
      json: { error: { code: 'unavailable', message: 'Service unavailable' } },
    }),
  );

  await boardName(page).fill('Down');
  await yourName(page).fill('Ali');
  await enter(page).click();

  await expect(toasts(page).getByRole('alert')).toHaveText(
    "Couldn't reach nook. Check your connection and try again.",
  );
  await expect(page).toHaveURL('/');
});

test('a server failure shows a server-side error toast', async ({ page }) => {
  await page.route('/api/boards', (route) =>
    route.fulfill({
      status: 500,
      json: { error: { code: 'internal', message: 'Internal error' } },
    }),
  );

  await boardName(page).fill('Broken');
  await yourName(page).fill('Ali');
  await enter(page).click();

  await expect(toasts(page).getByRole('alert')).toHaveText(
    'Something went wrong on our side. Try again.',
  );
  await expect(page).toHaveURL('/');
});

test('a pasted name over the raw input limit shows an inline error and does not submit', async ({
  page,
}) => {
  const posts = trackBoardPosts(page);
  await boardName(page).fill(`Retro${' '.repeat(240)}`);
  await yourName(page).fill('Ali');
  await enter(page).click();

  await expect(boardName(page)).toHaveAccessibleDescription(
    /^Board names can be up to 60 characters\./,
  );
  expect(posts).toEqual([]);
});

test("the server's invalid-name message shows inline", async ({ page }) => {
  await page.route('/api/boards', (route) =>
    route.fulfill({
      status: 400,
      json: { error: { code: 'invalid_board_name', message: 'That board name is not allowed.' } },
    }),
  );

  await boardName(page).fill('Edge case');
  await yourName(page).fill('Ali');
  await enter(page).click();

  await expect(boardName(page)).toHaveAccessibleDescription(/^That board name is not allowed\./);
  await expect(boardName(page)).toBeFocused();
  await boardName(page).fill('Edge case 2');
  await expect(boardName(page)).not.toHaveAttribute('aria-invalid');
});

test('prefills your name from last time', async ({ page }) => {
  await page.evaluate(() => localStorage.setItem('nook:display-name', 'Omar'));
  await page.reload();

  await expect(yourName(page)).toHaveValue('Omar');
});

test('fits a 375 px wide screen and hides the preview', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });

  await expect(page.getByRole('img', { name: /A shared board/ })).toBeHidden();
  await expect(boardName(page)).toBeVisible();
  await expect(enter(page)).toBeVisible();
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBe(0);
});

test('has no detectable accessibility violations', async ({ page }) => {
  for (const width of [1440, 375]) {
    await page.setViewportSize({ width, height: 900 });
    const results = await new AxeBuilder({ page }).analyze();
    expect(results.violations.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
  }

  await enter(page).click();
  const withErrors = await new AxeBuilder({ page }).analyze();
  expect(withErrors.violations.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
});
