import { participantColors } from '@nook/shared';
import {
  expect,
  test,
  type Browser,
  type BrowserContext,
  type Page,
  type WebSocketRoute,
} from '@playwright/test';
import { boardObjects as objects, boardPersisted as persisted } from './boardState';
import { canCreateBoards, createBoard, NO_DB_REASON } from './database';
import { strokeFills } from './penBoard';

/**
 * The sync provider (#20) and presence (#21) against the real gateway: every
 * participant is its own browser context, connected through the Vite proxy, or
 * straight to a deployed build with `E2E_BASE_URL` (#67, `e2e/remote.ts`) (AC-02,
 * AC-03, AC-04, AC-05, AC-07, RT-03, RT-04, RT-06, RT-07, RT-10).
 */

test.skip(!canCreateBoards && !process.env.CI, NO_DB_REASON);
// One test at a time: the gateway allows 16 open sockets per IP, and every
// participant here is a socket from the same machine.
test.describe.configure({ mode: 'default' });

type StatusWindow = Window & { __statusLog: string[] };

const DESKTOP = { width: 1440, height: 900 };
const PHONE = { width: 390, height: 844 };

const board = (page: Page) => page.getByRole('main', { name: 'Board' });
const pill = (page: Page) => page.getByRole('banner').getByRole('status');
const dot = (page: Page) =>
  page.getByRole('banner').getByRole('img', { name: /^(Live|Reconnecting|Offline)$/ });

const texts = async (page: Page) =>
  (await objects(page)).map((o) => ('text' in o ? o.text : o.type)).sort();
/** The statuses the top bar has shown since it first said Live (how fast that was varies). */
const statusesSinceLive = async (page: Page) => {
  const log = await page.evaluate(() => (window as unknown as StatusWindow).__statusLog);
  return log.slice(log.indexOf('live'));
};

interface JoinOptions {
  viewport?: { width: number; height: number };
  /** The display name to join as. */
  name?: string;
  /** The tab's participant id, to open the same participant in another context. */
  participantId?: string;
  /** Runs on the new context before the board opens (e.g. to route its sockets). */
  setup?: (context: BrowserContext) => Promise<void>;
}

/** Opens the board in a new browser context as someone who already joined. */
async function joinBoard(browser: Browser, slug: string, options: JoinOptions = {}) {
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

/**
 * Both participants hold the same board. On a deployed build the boards are read from
 * IndexedDB (`boardState.ts`), so first wait for writes still in flight there.
 */
async function expectSameBoard(page: Page, other: Page) {
  await Promise.all([persisted(page), persisted(other)]);
  expect(await objects(page)).toEqual(await objects(other));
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
  await expectSameBoard(bob, alice);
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
  await expectSameBoard(bob, alice);
  await Promise.all([alice.context().close(), bob.context().close()]);
});

for (const phone of [false, true]) {
  test(`edits made apart converge after a network loss, with the status ${
    phone ? 'dot at 390×844' : 'pill'
  } going Live → Offline → (Reconnecting →) Live (AC-07)`, async ({ browser }) => {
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
    await persisted(alice);
    expect(await texts(alice)).toEqual(['alice offline', 'before']);

    await alice.context().setOffline(false);
    await expectStatus(alice, 'Live', phone);
    const all = ['alice offline', 'before', 'bob while alice is away'];
    for (const page of [alice, bob]) await expect.poll(() => texts(page)).toEqual(all);
    await expectSameBoard(bob, alice);
    // Back online, a new 1 s grace starts. A resync that takes longer (the round trip to
    // a deployment far away, or a loaded machine: #108) shows Reconnecting until it
    // syncs, as RT-10 intends. Never anything else, and it must end Live.
    expect([
      ['live', 'offline', 'live'],
      ['live', 'offline', 'reconnecting', 'live'],
    ]).toContainEqual(await statusesSinceLive(alice));

    // The server holds each edit once: a newcomer loads exactly the same board.
    const carol = await joinBoard(browser, slug);
    await expect.poll(() => texts(carol)).toEqual(all);
    await expectSameBoard(carol, alice);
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
  await persisted(bob);
  expect(await texts(bob)).toEqual([]);

  reachable = true;
  await expect(pill(alice)).toHaveText('Live', { timeout: 15_000 });
  await expect.poll(() => texts(bob)).toEqual(['kept in the cache']);
  await expectSameBoard(bob, alice);
  await Promise.all([alice.context().close(), bob.context().close()]);
});

// Presence (#21). Everyone here joins one after another, each once Live, so each one's
// color can avoid those already on the board: sage, then blue, then plum.
const [CLAY, SAGE, BLUE, PLUM] = participantColors;

/** The top bar's avatar stack, named "N here: names" (desktop). */
const stack = (page: Page) => page.getByRole('banner').getByRole('group', { name: / here|so far/ });
/** The top bar's avatar count (phones). */
const count = (page: Page) =>
  page.getByRole('banner').getByRole('img', { name: /^(\d+ here|Just you so far)$/ });
const cursorOf = (page: Page, name: string) => page.locator(`[data-remote-cursor="${name}"]`);

/** Joins as `name` and waits until Live, so whoever joins next knows this one's color. */
async function joinLive(browser: Browser, slug: string, name: string, options: JoinOptions = {}) {
  const page = await joinBoard(browser, slug, { ...options, name });
  await expectStatus(page, 'Live', options.viewport === PHONE);
  return page;
}

/** Avatar colors in the stack, by name, as hex. */
async function avatarColors(page: Page): Promise<Record<string, string>> {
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

/** Where a remote cursor's tip is drawn, relative to the board. */
async function cursorPoint(page: Page, name: string) {
  return cursorOf(page, name).evaluate((el) => {
    const matrix = new DOMMatrix(getComputedStyle(el).transform);
    return { x: Math.round(matrix.e), y: Math.round(matrix.f) };
  });
}

/** `#RRGGBB` as the `rgb(r, g, b)` that computed styles report. */
function hexToRgb(hex: string): string {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  return `rgb(${r}, ${g}, ${b})`;
}

/** Moves the mouse to board point (x, y). */
async function pointAt(page: Page, x: number, y: number) {
  const box = await board(page).boundingBox();
  if (!box) throw new Error('board not visible');
  await page.mouse.move(box.x + x, box.y + y, { steps: 4 });
}

test('three participants see each other’s names, colors and moving cursors; one who leaves goes (AC-05, RT-03, RT-04)', async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const slug = await createBoard();
  const alice = await joinLive(browser, slug, 'Alice');
  const bob = await joinLive(browser, slug, 'Bob');
  const carol = await joinLive(browser, slug, 'Carol');
  const everyone = { Alice: alice, Bob: bob, Carol: carol };

  for (const [name, page] of Object.entries(everyone)) {
    await expect(stack(page)).toHaveAccessibleName(/^3 here: /);
    await expect(stack(page)).toContainText('3 here');
    // This participant first, in clay; the others in the colors they picked.
    expect(await avatarColors(page)).toEqual({
      Alice: name === 'Alice' ? CLAY : SAGE,
      Bob: name === 'Bob' ? CLAY : BLUE,
      Carol: name === 'Carol' ? CLAY : PLUM,
    });
  }

  for (const [name, page] of Object.entries(everyone)) {
    const watchers = Object.entries(everyone).filter(([other]) => other !== name);
    for (const [x, y] of [
      [300, 250],
      [700, 450],
    ] as const) {
      await pointAt(page, x, y);
      for (const [, watcher] of watchers) {
        await expect(cursorOf(watcher, name)).toBeVisible();
        await expect(cursorOf(watcher, name)).toContainText(name);
        await expect.poll(() => cursorPoint(watcher, name)).toEqual({ x, y });
      }
    }
    // Off the canvas (onto the top bar), the cursor goes for everyone else.
    await page.getByRole('banner').hover();
    for (const [, watcher] of watchers) await expect(cursorOf(watcher, name)).toHaveCount(0);
  }
  // Nobody sees their own cursor drawn back at them.
  for (const [name, page] of Object.entries(everyone)) {
    await expect(cursorOf(page, name)).toHaveCount(0);
  }

  await carol.context().close();
  for (const page of [alice, bob]) {
    await expect(stack(page)).toHaveAccessibleName(/^2 here: /, { timeout: 35_000 });
    expect(Object.keys(await avatarColors(page)).sort()).toEqual(['Alice', 'Bob']);
  }
  await Promise.all([alice.context().close(), bob.context().close()]);
});

test('a stroke shows for others in the drawer’s color before the pen lifts (AC-04)', async ({
  browser,
}) => {
  const slug = await createBoard();
  const alice = await joinLive(browser, slug, 'Alice');
  const bob = await joinLive(browser, slug, 'Bob');
  await expect(stack(alice)).toHaveAccessibleName(/^2 here: /);

  await alice.keyboard.press('p');
  const box = await board(alice).boundingBox();
  if (!box) throw new Error('board not visible');
  await alice.mouse.move(box.x + 300, box.y + 300);
  await alice.mouse.down();
  for (let i = 1; i <= 8; i++)
    await alice.mouse.move(box.x + 300 + i * 30, box.y + 300 + (i % 2) * 40);

  // Bob sees it in Alice's color (sage), while it is not yet on the board.
  await expect.poll(async () => (await strokeFills(bob)).drafts).toEqual([SAGE]);
  expect((await objects(bob)).filter((o) => o.type === 'stroke')).toEqual([]);

  await alice.mouse.up();
  await expect.poll(async () => (await strokeFills(bob)).drafts).toBeNull();
  await expect.poll(async () => (await objects(bob)).map((o) => o.type)).toEqual(['stroke']);
  await Promise.all([alice.context().close(), bob.context().close()]);
});

// Remote selection (#22, RT-05).
type KonvaRect = { getAttrs(): Record<string, unknown>; getClientRect(): Box };
type Box = { x: number; y: number; width: number; height: number };
type KonvaWindow = Window & {
  Konva: {
    stages: { getLayers(): { getAttrs(): { name?: string }; find(s: string): KonvaRect[] }[] }[];
  };
};

/** Others' selection outlines on the page: color, and box on the board in screen pixels. */
function remoteOutlines(page: Page): Promise<{ color: string; box: Box }[]> {
  return page.evaluate(() => {
    const layers = (window as unknown as KonvaWindow).Konva.stages[0]?.getLayers() ?? [];
    const layer = layers.find((candidate) => candidate.getAttrs().name === 'remote-selections');
    return (layer?.find('Rect') ?? []).map((rect) => ({
      color: String(rect.getAttrs().stroke),
      box: rect.getClientRect(),
    }));
  });
}

const editingTag = (page: Page, name: string) => page.locator(`[data-remote-editing="${name}"]`);

test('others see a selection outline and an "is editing" tag in the selector’s color, gone when they deselect or stop (RT-05)', async ({
  browser,
}) => {
  const slug = await createBoard();
  const alice = await joinLive(browser, slug, 'Alice');
  const bob = await joinLive(browser, slug, 'Bob');
  await expect(stack(alice)).toHaveAccessibleName(/^2 here: /);

  await addNote(alice, 400, 400, 'Plan');
  await expect.poll(async () => (await objects(bob)).length).toBe(1);
  const [note] = await objects(bob);
  if (note?.type !== 'sticky') throw new Error('expected a note');
  const box = await board(alice).boundingBox();
  if (!box) throw new Error('board not visible');
  const center = { x: box.x + note.x + note.w / 2, y: box.y + note.y + note.h / 2 };
  const empty = { x: box.x + 1100, y: box.y + 200 };

  // Selected: Bob sees the note outlined in Alice's color (sage), around it; Alice
  // sees no outline of her own.
  await alice.mouse.click(center.x, center.y);
  await expect.poll(() => remoteOutlines(bob)).toHaveLength(1);
  const [outline] = await remoteOutlines(bob);
  expect(outline?.color).toBe(SAGE);
  expect(outline?.box.x).toBeLessThan(note.x);
  expect(outline?.box.y).toBeLessThan(note.y);
  expect((outline?.box.x ?? 0) + (outline?.box.width ?? 0)).toBeGreaterThan(note.x + note.w);
  expect((outline?.box.y ?? 0) + (outline?.box.height ?? 0)).toBeGreaterThan(note.y + note.h);
  expect(await remoteOutlines(alice)).toEqual([]);
  await expect(editingTag(bob, 'Alice')).toHaveCount(0);

  // Deselected: the outline goes.
  await alice.mouse.click(empty.x, empty.y);
  await expect.poll(() => remoteOutlines(bob)).toEqual([]);

  // Editing: the tag shows above the note, in sage, with the outline.
  await alice.mouse.dblclick(center.x, center.y);
  await expect(alice.getByRole('textbox', { name: 'Note text' })).toBeFocused();
  await expect(editingTag(bob, 'Alice')).toHaveText('Alice is editing');
  await expect(editingTag(bob, 'Alice')).toHaveCSS('background-color', hexToRgb(SAGE));
  const bobBoard = await board(bob).boundingBox();
  const tag = await editingTag(bob, 'Alice').boundingBox();
  if (!bobBoard || !tag) throw new Error('tag not visible');
  expect(tag.y + tag.height).toBeLessThanOrEqual(bobBoard.y + note.y);
  expect(tag.x).toBeLessThan(bobBoard.x + note.x + note.w);
  expect(tag.x + tag.width).toBeGreaterThan(bobBoard.x + note.x + note.w);
  expect((await remoteOutlines(bob)).map((o) => o.color)).toEqual([SAGE]);

  // Done editing: tag and outline go.
  await alice.keyboard.press('Escape');
  await expect(editingTag(bob, 'Alice')).toHaveCount(0);
  await expect.poll(() => remoteOutlines(bob)).toEqual([]);
  await Promise.all([alice.context().close(), bob.context().close()]);
});

test('the same participant in two tabs counts once', async ({ browser }) => {
  const slug = await createBoard();
  const participantId = 'e2e-same-person-twice';
  const first = await joinLive(browser, slug, 'Alice', { participantId });
  const bob = await joinLive(browser, slug, 'Bob');
  const second = await joinLive(browser, slug, 'Alice', { participantId });

  for (const page of [first, second, bob]) {
    await expect(stack(page)).toHaveAccessibleName(/^2 here: /);
  }
  // Both of Alice's tabs show as her one color to Bob, and her other tab's pointer
  // isn't a stranger's cursor to her.
  expect(await avatarColors(bob)).toEqual({ Bob: CLAY, Alice: SAGE });
  await pointAt(second, 400, 300);
  await expect(cursorOf(bob, 'Alice')).toBeVisible();
  await expect(cursorOf(first, 'Alice')).toHaveCount(0);
  await Promise.all([first, second, bob].map((page) => page.context().close()));
});

test('on a phone (390×844) the top bar counts who is here, and the count drops as they leave', async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const slug = await createBoard();
  const alice = await joinLive(browser, slug, 'Alice', { viewport: PHONE });
  await expect(count(alice)).toHaveAccessibleName('Just you so far');
  await expect(count(alice)).toHaveText('1');
  await expect(stack(alice)).toBeHidden();

  const bob = await joinLive(browser, slug, 'Bob', { viewport: PHONE });
  const carol = await joinLive(browser, slug, 'Carol', { viewport: PHONE });
  for (const page of [alice, bob, carol]) {
    await expect(count(page)).toHaveAccessibleName('3 here');
    await expect(count(page)).toHaveText('3');
  }

  await carol.context().close();
  for (const page of [alice, bob]) {
    await expect(count(page)).toHaveAccessibleName('2 here', { timeout: 35_000 });
    await expect(count(page)).toHaveText('2');
  }
  await bob.context().close();
  await expect(count(alice)).toHaveAccessibleName('Just you so far', { timeout: 35_000 });
  await alice.context().close();
});
