import { expect, type Page, type Response } from '@playwright/test';
import { boardObjects as objects, boardPersisted as persisted } from '../boardState';
import { createBoard, postBoard } from '../database';
import { pill } from '../participants';
import { SMOKE_CRITERIA, smokeSlug as slugFor } from '../../../../scripts/e2e-target.mjs';
import { smokeBaseUrl, smokeSuffix } from '../remote';

/** The acceptance criteria the production smoke runs (`pnpm smoke:prod`). */
export type SmokeCriterion = (typeof SMOKE_CRITERIA)[number];

/**
 * The board a smoke spec reuses on every run: `smoke-ac01-<suffix>` … `smoke-ac05-<suffix>`,
 * with the secret `SMOKE_BOARD_SUFFIX`, so nobody else can find, fill or hold it.
 */
export function smokeSlug(criterion: SmokeCriterion): string {
  if (!smokeSuffix) throw new Error('smoke boards are only for the production smoke');
  return slugFor(criterion, smokeSuffix);
}

/**
 * The board an acceptance spec works on: a fresh one, or in the production smoke the
 * spec's fixed board, so repeated runs never add boards there. Only the very first run
 * creates it; after that, asking for it joins it (which spends no creation limit,
 * ADR-007).
 */
export async function acceptanceBoard(criterion: SmokeCriterion): Promise<string> {
  if (!smokeBaseUrl) return createBoard();
  const slug = smokeSlug(criterion);
  const response = await postBoard(smokeBaseUrl, slug);
  if (response.status !== 200 && response.status !== 201) {
    throw new Error(`opening ${slug}: HTTP ${response.status}`);
  }
  return slug;
}

/**
 * In the production smoke, empties the reused board once this participant has synced
 * it, so each run starts from a blank board and leaves only what it added. Live means
 * the board is synced, so selecting everything catches all of it, whatever the cache
 * has written yet. A fresh board is already empty.
 */
export async function emptyReusedBoard(page: Page): Promise<void> {
  if (!smokeBaseUrl) return;
  await expect(pill(page)).toHaveText('Live');
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('Delete');
  await persisted(page);
  await expect.poll(() => objects(page)).toEqual([]);
}

/** The answer to the page's next `POST /api/boards`: entering a name on the landing page. */
export function nextBoardsAnswer(page: Page): Promise<Response> {
  return page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/boards',
  );
}
