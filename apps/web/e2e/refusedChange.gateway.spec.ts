import { getObjectsMap, getObjectText, MAX_TEXT_LENGTH } from '@nook/shared';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { boardObjects } from './boardState';
import { createBoard, hasLocalDb, NO_DB_REASON, storedBoard } from './database';
import { stack } from './participants';

/**
 * A change the gateway refused is rolled back on its sender's side (#148): the sender
 * fetches the board as saved, swaps it in for its own doc and offline copy, and never
 * sends the refused change again. Two participants in separate browser contexts.
 */

test.skip(!hasLocalDb && !process.env.CI, NO_DB_REASON);
// One test at a time: the gateway allows 16 open sockets per IP.
test.describe.configure({ mode: 'default' });

interface Hooks {
  addNotesUnchecked(lengths: number[]): string[];
}
type HookedWindow = Window & { __nookTest: Hooks };

const tools = (page: Page) => page.getByRole('toolbar', { name: 'Tools' });
const undoButton = (page: Page) => tools(page).getByRole('button', { name: 'Undo' });
const statusLog = (page: Page) =>
  page.evaluate(() => (window as unknown as { __statusLog: string[] }).__statusLog.slice());

/** Joins in a new context, logging its sockets and every status the top bar shows. */
async function join(browser: Browser, slug: string, name: string, sockets: string[] = []) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  page.on('websocket', (ws) => sockets.push(ws.url()));
  await page.addInitScript((n) => {
    sessionStorage.setItem('nook:display-name', n);
    const log: string[] = [];
    Object.assign(window, { __statusLog: log });
    new MutationObserver(() => {
      const status = document.querySelector('header [data-status]')?.getAttribute('data-status');
      if (status && log.at(-1) !== status) log.push(status);
    }).observe(document, { subtree: true, childList: true, attributes: true });
  }, name);
  await page.goto(`/b/${slug}`);
  await expect(page.getByRole('banner').getByRole('status')).toHaveText('Live', {
    timeout: 20_000,
  });
  return page;
}

/** Each object's id and text, as this page's doc holds them, in id order. */
async function contents(page: Page) {
  const objects = await boardObjects(page);
  return objects
    .map((object) => ({ id: object.id, text: 'text' in object ? object.text : undefined }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

/** The same, for the board as the database stores it. */
async function storedContents(slug: string) {
  const doc = await storedBoard(slug);
  return [...getObjectsMap(doc).keys()]
    .map((id) => ({ id, text: getObjectText(doc, id)?.toString() }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

async function addNoteWithTool(page: Page, x: number) {
  await tools(page).getByRole('button', { name: 'Sticky note', exact: true }).click();
  const box = await page.getByRole('main', { name: 'Board' }).boundingBox();
  if (!box) throw new Error('board not visible');
  await page.mouse.click(box.x + x, box.y + 400);
  await page.keyboard.press('Escape');
}

test('a refused note is rolled back for its sender, sent once, and stays gone after a reload', async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const slug = await createBoard();
  const sockets: string[] = [];
  const alice = await join(browser, slug, 'Alice', sockets);
  const bob = await join(browser, slug, 'Bob');

  // A note the gateway accepts, in Alice's undo history.
  await addNoteWithTool(alice, 300);
  await expect.poll(async () => (await contents(bob)).length).toBe(1);
  await expect(undoButton(alice)).toBeEnabled();
  const before = { sockets: sockets.length, statuses: (await statusLog(alice)).length };

  // A note one character over the text limit, as a modified client makes it (#220).
  const [refused] = await alice.evaluate(
    (length) => (window as unknown as HookedWindow).__nookTest.addNotesUnchecked([length]),
    MAX_TEXT_LENGTH + 1,
  );
  await expect(alice.getByRole('alert')).toHaveText(
    'Text can be up to 10,000 characters. Your latest change wasn’t saved.',
  );

  // Alice ends up with the board as saved, like Bob: her accepted note, not the refused one.
  await expect.poll(() => contents(alice)).toEqual(await storedContents(slug));
  expect(await contents(alice)).toEqual(await contents(bob));
  expect((await contents(alice)).map((o) => o.id)).not.toContain(refused);
  expect(await contents(alice)).toHaveLength(1);

  // Sent once: one fetch and one socket for the fetched doc, which the gateway keeps. A
  // client resending the change would reconnect after 1, 2, 4 and 8 s.
  await alice.waitForTimeout(15_000);
  expect(sockets.length - before.sockets).toBe(2);
  const since = (await statusLog(alice)).slice(before.statuses);
  expect(since.filter((status) => status === 'reconnecting').length).toBeLessThanOrEqual(1);
  expect(since).not.toContain('offline');
  await expect(alice.getByRole('banner').getByRole('status')).toHaveText('Live');
  // Her presence moved to the new doc: each sees the other, once.
  for (const page of [alice, bob]) {
    await expect(stack(page)).toHaveAccessibleName(/^2 here: /);
    await expect(stack(page)).toHaveAccessibleName(/Alice/);
    await expect(stack(page)).toHaveAccessibleName(/Bob/);
  }

  // Her undo history went with the old doc: nothing to undo, so nothing can come back.
  await expect(undoButton(alice)).toBeDisabled();

  // Both ways, changes still flow.
  await addNoteWithTool(bob, 700);
  await expect.poll(async () => (await contents(alice)).length).toBe(2);
  await addNoteWithTool(alice, 1000);
  await expect.poll(async () => (await contents(bob)).length).toBe(3);
  // Undo takes back only Alice's own new note (ADR-005).
  await undoButton(alice).click();
  await expect.poll(async () => (await contents(bob)).length).toBe(2);
  expect(await contents(alice)).toEqual(await contents(bob));
  await expect(undoButton(alice)).toBeDisabled();

  // The offline copy was replaced too: a reload brings nothing refused back.
  await alice.reload();
  await expect(alice.getByRole('banner').getByRole('status')).toHaveText('Live');
  await alice.waitForTimeout(3_000);
  await expect(alice.getByRole('alert')).toHaveCount(0);
  expect(await contents(alice)).toEqual(await contents(bob));
  expect(await contents(alice)).toEqual(await storedContents(slug));
  await Promise.all([alice.context().close(), bob.context().close()]);
});
