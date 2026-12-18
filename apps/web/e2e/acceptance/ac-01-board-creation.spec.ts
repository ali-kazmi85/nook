import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { canCreateBoards, NO_DB_REASON } from '../database';
import { enterByName, newVisitor } from '../participants';
import { smokeBaseUrl } from '../remote';
import { nextBoardsAnswer, smokeSlug } from './acceptanceBoard';

/**
 * AC-01: Board Creation (PRD 9). A user enters a previously unused board name; Nook
 * creates the board; the user is redirected to the workspace.
 *
 * The production smoke types its own name, `smoke-ac01-<secret suffix>`, so only its
 * first run finds it unused, and only that run can have set its title. Later runs go through the same form, request and redirect, and Nook
 * answers with the board the first run created (`created: false`).
 */

test.skip(!canCreateBoards && !process.env.CI, NO_DB_REASON);

test('AC-01: a previously unused name creates the board and opens its workspace', async ({
  browser,
}) => {
  const id = randomUUID().slice(0, 8);
  const [name, slug] = smokeBaseUrl
    ? [smokeSlug('ac01'), smokeSlug('ac01')]
    : [`Design Sync ${id}`, `design-sync-${id}`];
  const page = await newVisitor(browser);
  const lookup = async () => (await page.request.get(`/api/boards/${slug}`)).status();
  // Unused: no board has this name yet.
  if (!smokeBaseUrl) expect(await lookup()).toBe(404);

  const answer = nextBoardsAnswer(page);
  await enterByName(page, name, 'Ali', slug);

  // Nook created it, and the workspace shows it under the name as typed.
  const response = await answer;
  const created = !smokeBaseUrl || response.status() === 201;
  expect(response.status()).toBe(created ? 201 : 200);
  expect(await response.json()).toEqual({ slug, displayName: name, created });
  expect(await lookup()).toBe(200);
  await expect(page.getByRole('banner').getByRole('heading', { level: 1 })).toHaveText(name);
  await expect(page.getByRole('toolbar', { name: 'Tools' })).toBeVisible();
  const stored = await page.evaluate(() => [
    sessionStorage.getItem('nook:display-name'),
    localStorage.getItem('nook:display-name'),
  ]);
  expect(stored).toEqual(['Ali', 'Ali']);
  await page.context().close();
});
