import type { BoardObject } from '@nook/shared';
import {
  expect,
  test,
  type Browser,
  type BrowserContext,
  type Page,
  type WebSocketRoute,
} from '@playwright/test';
import { createBoard, hasLocalDb, NO_DB_REASON } from './database';

/**
 * The sync provider (#20) against the real gateway: every participant is its own
 * browser context, connected through the Vite proxy (AC-02, AC-03, AC-07, RT-06,
 * RT-07, RT-10).
 */

test.skip(!hasLocalDb && !process.env.CI, NO_DB_REASON);
// One test at a time: the gateway allows 8 open sockets per IP, and every
// participant here is a socket from the same machine.
test.describe.configure({ mode: 'default' });

interface TestHooks {
  objects(): BoardObject[];
  persisted(): Promise<void>;
}
type HookedWindow = Window & { __nookTest: TestHooks; __statusLog: string[] };

const DESKTOP = { width: 1440, height: 900 };
const PHONE = { width: 390, height: 844 };

const board = (page: Page) => page.getByRole('main', { name: 'Board' });
const pill = (page: Page) => page.getByRole('banner').getByRole('status');
const dot = (page: Page) =>
  page.getByRole('banner').getByRole('img', { name: /^(Live|Reconnecting|Offline)$/ });

const objects = (page: Page) =>
  page.evaluate(() => (window as unknown as HookedWindow).__nookTest.objects());
const persisted = (page: Page) =>
  page.evaluate(() => (window as unknown as HookedWindow).__nookTest.persisted());
const texts = async (page: Page) =>
  (await objects(page)).map((o) => ('text' in o ? o.text : o.type)).sort();
/** The statuses the top bar has shown since it first said Live (how fast that was varies). */
const statusesSinceLive = async (page: Page) => {
  const log = await page.evaluate(() => (window as unknown as HookedWindow).__statusLog);
  return log.slice(log.indexOf('live'));
};

interface JoinOptions {
  viewport?: { width: number; height: number };
  /** Runs on the new context before the board opens (e.g. to route its sockets). */
  setup?: (context: BrowserContext) => Promise<void>;
}

/** Opens the board in a new browser context as someone who already joined. */
async function joinBoard(browser: Browser, slug: string, options: JoinOptions = {}) {
  const context = await browser.newContext({ viewport: options.viewport ?? DESKTOP });
  await options.setup?.(context);
  const page = await context.newPage();
  await page.addInitScript(() => {
    sessionStorage.setItem('nook:display-name', 'Ali');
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
  });
  await page.goto(`/b/${slug}`);
  await expect(board(page)).toBeVisible();
  return page;
}

/** Places a sticky note with the tool rail and types `text` into it. */
async function addNote(page: Page, x: number, y: number, text: string) {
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

/** Waits until the participant's status reads `label`, on the pill or (phones) the dot. */
async function expectStatus(page: Page, label: 'Live' | 'Offline', phone: boolean) {
  if (phone) {
    await expect(dot(page)).toBeVisible();
    await expect(dot(page)).toHaveAccessibleName(label);
    await expect(pill(page)).toBeHidden();
  } else {
    await expect(pill(page)).toHaveText(label);
  }
}

test('a second participant sees the same canvas (AC-02)', async ({ browser }) => {
  const slug = await createBoard();
  const alice = await joinBoard(browser, slug);
  await expect(pill(alice)).toHaveText('Live');
  await addNote(alice, 400, 300, 'hello from alice');

  const bob = await joinBoard(browser, slug);
  await expect(pill(bob)).toHaveText('Live');
  await expect.poll(() => texts(bob)).toEqual(['hello from alice']);
  expect(await objects(bob)).toEqual(await objects(alice));
  await Promise.all([alice.context().close(), bob.context().close()]);
});

test('notes created at the same time both survive, for both (AC-03)', async ({ browser }) => {
  const slug = await createBoard();
  const [alice, bob] = await Promise.all([joinBoard(browser, slug), joinBoard(browser, slug)]);
  await Promise.all([expect(pill(alice)).toHaveText('Live'), expect(pill(bob)).toHaveText('Live')]);

  await Promise.all([addNote(alice, 300, 300, 'from alice'), addNote(bob, 700, 300, 'from bob')]);

  for (const page of [alice, bob]) {
    await expect.poll(() => texts(page)).toEqual(['from alice', 'from bob']);
  }
  expect(await objects(bob)).toEqual(await objects(alice));
  await Promise.all([alice.context().close(), bob.context().close()]);
});

for (const phone of [false, true]) {
  test(`edits made apart converge after a network loss, with the status ${
    phone ? 'dot at 390×844' : 'pill'
  } going Live → Offline → Live (AC-07)`, async ({ browser }) => {
    const slug = await createBoard();
    const alice = await joinBoard(browser, slug, { viewport: phone ? PHONE : DESKTOP });
    const bob = await joinBoard(browser, slug);
    await expectStatus(alice, 'Live', phone);
    await addNote(bob, 300, 200, 'before');
    await expect.poll(() => texts(alice)).toEqual(['before']);

    await alice.context().setOffline(true);
    await expectStatus(alice, 'Offline', phone);
    await addNote(bob, 300, 500, 'bob while alice is away');
    await addNote(alice, 200, 400, 'alice offline');
    await expect.poll(() => texts(bob)).toEqual(['before', 'bob while alice is away']);
    expect(await texts(alice)).toEqual(['alice offline', 'before']);

    await alice.context().setOffline(false);
    await expectStatus(alice, 'Live', phone);
    const all = ['alice offline', 'before', 'bob while alice is away'];
    for (const page of [alice, bob]) await expect.poll(() => texts(page)).toEqual(all);
    expect(await objects(bob)).toEqual(await objects(alice));
    expect(await statusesSinceLive(alice)).toEqual(['live', 'offline', 'live']);

    // The server holds each edit once: a newcomer loads exactly the same board.
    const carol = await joinBoard(browser, slug);
    await expect.poll(() => texts(carol)).toEqual(all);
    expect(await objects(carol)).toEqual(await objects(alice));
    await Promise.all([alice, bob, carol].map((page) => page.context().close()));
  });
}

test('a planned server close (4000) reconnects without any status change', async ({ browser }) => {
  const slug = await createBoard();
  const sockets: { page: WebSocketRoute; server: WebSocketRoute }[] = [];
  // Passes every frame through to the real gateway, so the test can close the page side.
  const alice = await joinBoard(browser, slug, {
    setup: (context) =>
      context.routeWebSocket(/\/api\/sync\//, (page) => {
        sockets.push({ page, server: page.connectToServer() });
      }),
  });
  const bob = await joinBoard(browser, slug);
  await expect(pill(alice)).toHaveText('Live');
  await expect.poll(() => sockets.length).toBe(1);

  const [rotated] = sockets;
  if (!rotated) throw new Error('no socket');
  await rotated.page.close({ code: 4000, reason: 'rotate' });
  await rotated.server.close();
  await expect.poll(() => sockets.length).toBe(2);

  await addNote(bob, 400, 300, 'after the rotation');
  await expect.poll(() => texts(alice)).toEqual(['after the rotation']);
  await addNote(alice, 700, 300, 'alice after it too');
  await expect.poll(() => texts(bob)).toEqual(['after the rotation', 'alice after it too']);
  // Well past the 1 s after which a real disconnect would show.
  await alice.waitForTimeout(1_500);
  expect(await statusesSinceLive(alice)).toEqual(['live']);
  await Promise.all([alice.context().close(), bob.context().close()]);
});

test('edits cached while the gateway is out of reach survive a reload and sync once it is back', async ({
  browser,
}) => {
  const slug = await createBoard();
  let reachable = false;
  const alice = await joinBoard(browser, slug, {
    setup: (context) =>
      context.routeWebSocket(/\/api\/sync\//, (socket) => {
        if (reachable) socket.connectToServer();
        else void socket.close();
      }),
  });
  await addNote(alice, 400, 300, 'kept in the cache');
  await persisted(alice);
  await alice.reload();
  await expect(alice.getByRole('toolbar', { name: 'Tools' })).toBeVisible();
  await expect.poll(() => texts(alice)).toEqual(['kept in the cache']);
  await expect(pill(alice)).not.toHaveText('Live');

  const bob = await joinBoard(browser, slug);
  await expect(pill(bob)).toHaveText('Live');
  expect(await texts(bob)).toEqual([]);

  reachable = true;
  await expect(pill(alice)).toHaveText('Live', { timeout: 15_000 });
  await expect.poll(() => texts(bob)).toEqual(['kept in the cache']);
  expect(await objects(bob)).toEqual(await objects(alice));
  await Promise.all([alice.context().close(), bob.context().close()]);
});
