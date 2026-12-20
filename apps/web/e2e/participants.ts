import { participantColors } from '@nook/shared';
import { expect, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { boardObjects as objects, boardPersisted as persisted } from './boardState';
import { cursorOf, cursorPoint } from './presenceBoard';

/**
 * Participants on the real gateway, each in their own browser context, for the
 * realtime and acceptance specs (#20, #21, #26). Work against a local build and a
 * deployed one alike (no test hooks needed).
 */

export { cursorOf, cursorPoint };

type StatusWindow = Window & { __statusLog: string[] };

export const DESKTOP = { width: 1440, height: 900 };
export const PHONE = { width: 390, height: 844 };

// Everyone sees themselves in clay. Participants joining one after another, each once
// Live, pick the next free color: sage, then blue, then plum.
export const [CLAY, SAGE, BLUE, PLUM] = participantColors;

export const board = (page: Page) => page.getByRole('main', { name: 'Board' });
export const pill = (page: Page) => page.getByRole('banner').getByRole('status');
const dot = (page: Page) =>
  page.getByRole('banner').getByRole('img', { name: /^(Live|Syncing|Reconnecting|Offline)$/ });
/** The top bar's avatar stack, named "N here: names" (desktop). */
export const stack = (page: Page) =>
  page.getByRole('banner').getByRole('group', { name: / here|so far/ });
/** The top bar's avatar count (phones). */
export const count = (page: Page) =>
  page.getByRole('banner').getByRole('img', { name: /^(\d+ here|Just you so far)$/ });

/** The board's objects as their texts (or types, for objects without text), sorted. */
export const texts = async (page: Page) =>
  (await objects(page)).map((o) => ('text' in o ? o.text : o.type)).sort();

/** The statuses the top bar has shown since it first said Live (how fast that was varies). */
export const statusesSinceLive = async (page: Page) => {
  const log = await page.evaluate(() => (window as unknown as StatusWindow).__statusLog);
  return log.slice(log.indexOf('live'));
};

export interface JoinOptions {
  viewport?: { width: number; height: number };
  /** The display name to join as. */
  name?: string;
  /** The tab's participant id, to open the same participant in another context. */
  participantId?: string;
  /** Runs on the new context before the board opens (e.g. to route its sockets). */
  setup?: (context: BrowserContext) => Promise<void>;
}

/** Opens the board in a new browser context as someone who already joined. */
export async function joinBoard(browser: Browser, slug: string, options: JoinOptions = {}) {
  const context = await browser.newContext({ viewport: options.viewport ?? DESKTOP });
  await options.setup?.(context);
  const page = await context.newPage();
  await page.addInitScript(
    ({ name, participantId }) => {
      sessionStorage.setItem('nook:display-name', name);
      if (participantId) sessionStorage.setItem('nook:participant-id', participantId);
      // Every status the top bar shows, in order, with repeats collapsed.
      const log: string[] = [];
      Object.assign(window, { __statusLog: log });
      const record = () => {
        const status = document.querySelector('header [data-status]')?.getAttribute('data-status');
        if (status && log.at(-1) !== status) log.push(status);
      };
      new MutationObserver(record).observe(document, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ['data-status'],
      });
    },
    { name: options.name ?? 'Ali', participantId: options.participantId },
  );
  await page.goto(`/b/${slug}`);
  await expect(board(page)).toBeVisible();
  return page;
}

/** Joins as `name` and waits until Live, so whoever joins next knows this one's color. */
export async function joinLive(
  browser: Browser,
  slug: string,
  name: string,
  options: JoinOptions = {},
) {
  const page = await joinBoard(browser, slug, { ...options, name });
  await expectStatus(page, 'Live', options.viewport === PHONE);
  return page;
}

/** A new visitor: a new browser context, at desktop size. */
export async function newVisitor(browser: Browser): Promise<Page> {
  return (await browser.newContext({ viewport: DESKTOP })).newPage();
}

/**
 * The visitor types `boardName` and their own name on the landing page and enters, as
 * PRD 3.1 has it. Resolves once the workspace for `slug` shows.
 */
export async function enterByName(page: Page, boardName: string, name: string, slug: string) {
  await page.goto('/');
  await page.getByRole('textbox', { name: 'Board name' }).fill(boardName);
  await page.getByRole('textbox', { name: 'Your name' }).fill(name);
  await page.getByRole('textbox', { name: 'Board name' }).press('Enter');
  await expect(page).toHaveURL(`/b/${encodeURIComponent(slug)}`);
  await expect(board(page)).toBeVisible();
}

/** Places a sticky note with the tool rail and types `text` into it. */
export async function addNote(page: Page, x: number, y: number, text: string) {
  await page
    .getByRole('toolbar', { name: 'Tools' })
    .getByRole('button', { name: 'Sticky note', exact: true })
    .click();
  const box = await board(page).boundingBox();
  if (!box) throw new Error('board not visible');
  await page.mouse.click(box.x + x, box.y + y);
  const editor = page.getByRole('textbox', { name: 'Note text' });
  await expect(editor).toBeFocused();
  await editor.pressSequentially(text);
  await page.keyboard.press('Escape');
}

/**
 * Both participants hold the same board. On a deployed build the boards are read from
 * IndexedDB (`boardState.ts`), so first wait for writes still in flight there.
 */
export async function expectSameBoard(page: Page, other: Page) {
  await Promise.all([persisted(page), persisted(other)]);
  expect(await objects(page)).toEqual(await objects(other));
}

/** Waits until the participant's status reads `label`, on the pill or (phones) the dot. */
export async function expectStatus(page: Page, label: 'Live' | 'Offline', phone: boolean) {
  if (phone) {
    await expect(dot(page)).toBeVisible();
    await expect(dot(page)).toHaveAccessibleName(label);
    await expect(pill(page)).toBeHidden();
  } else {
    await expect(pill(page)).toHaveText(label);
  }
}

/** Who the top bar says is here (desktop): the count and the names, from its stack. */
export async function hereList(page: Page): Promise<{ count: number; names: string[] }> {
  const label = (await stack(page).getAttribute('aria-label')) ?? '';
  const many = /^(\d+) here: (.*)$/.exec(label);
  if (many) return { count: Number(many[1]), names: (many[2] ?? '').split(', ') };
  return { count: 1, names: [label.replace(/^Just you so far: /, '')] };
}

/** Avatar colors in the stack, by name, as hex. */
export async function avatarColors(page: Page): Promise<Record<string, string>> {
  return stack(page)
    .locator('li[title]')
    .evaluateAll((items) =>
      Object.fromEntries(
        items.map((item) => {
          const [r, g, b] = (getComputedStyle(item).backgroundColor.match(/\d+/g) ?? []).map(
            Number,
          );
          const hex = [r, g, b].map((v) => (v ?? 0).toString(16).padStart(2, '0')).join('');
          return [item.getAttribute('title') ?? '', `#${hex.toUpperCase()}`];
        }),
      ),
    );
}

/** Moves the mouse to board point (x, y). */
export async function pointAt(page: Page, x: number, y: number) {
  const box = await board(page).boundingBox();
  if (!box) throw new Error('board not visible');
  await page.mouse.move(box.x + x, box.y + y, { steps: 4 });
}
