import {
  getObjectsMap,
  getObjectText,
  MAX_OBJECTS,
  MAX_SNAPSHOT_BYTES,
  MAX_STROKE_POINTS,
  MAX_TEXT_LENGTH,
  META_KEY,
} from '@nook/shared';
import { addNotes } from '@nook/shared/test-fixtures';
import { expect, test, type Browser, type Page } from '@playwright/test';
import * as Y from 'yjs';
import { boardObjects } from './boardState';
import { createBoard, hasLocalDb, NO_DB_REASON, storedBoard, storeUpdate } from './database';

/**
 * ADR-007 limits against the real gateway (#24), with two participants in separate
 * browser contexts. A participant whose change the gateway refuses is told with a
 * toast; the other never receives the change, and the database never stores it. The
 * page's own helpers already stop these changes, so the test hooks make them the way
 * a racing or modified client would.
 */

test.skip(!hasLocalDb && !process.env.CI, NO_DB_REASON);
// One test at a time: the gateway allows 16 open sockets per IP.
test.describe.configure({ mode: 'default' });

interface Hooks {
  objects(): { id: string; text?: string }[];
  addNotesUnchecked(lengths: number[]): string[];
  insertTextUnchecked(id: string, text: string): void;
  addStrokeUnchecked(points: number): string;
}
type HookedWindow = Window & { __nookTest: Hooks };

const board = (page: Page) => page.getByRole('main', { name: 'Board' });
const pill = (page: Page) => page.getByRole('banner').getByRole('status');
const tools = (page: Page) => page.getByRole('toolbar', { name: 'Tools' });
const zoomIn = (page: Page) => page.getByRole('button', { name: 'Zoom in' });
const readOnlyNotice = (page: Page) =>
  page.getByRole('main').getByText('This board has reached its 20 MB size limit');
const statusLog = (page: Page) =>
  page.evaluate(() => (window as unknown as { __statusLog: string[] }).__statusLog.slice());
const zoom = (page: Page) =>
  page.evaluate(
    () =>
      (window as unknown as { __nookTest: { camera(): { zoom: number } } }).__nookTest.camera()
        .zoom,
  );

/** The lasting read-only state: a notice saying why, no editing tools, zoom still there. */
async function expectReadOnly(page: Page) {
  await expect(readOnlyNotice(page)).toBeVisible();
  await expect(tools(page)).toBeHidden();
  await expect(zoomIn(page)).toBeVisible();
  const before = await zoom(page);
  await zoomIn(page).click();
  await expect.poll(() => zoom(page)).toBeGreaterThan(before);
  // The notice sits in the viewport, clear of the top bar.
  const notice = await readOnlyNotice(page).boundingBox();
  const bar = await page.getByRole('banner').boundingBox();
  const size = page.viewportSize();
  if (!notice || !bar || !size) throw new Error('not laid out');
  expect(notice.y).toBeGreaterThanOrEqual(bar.y + bar.height);
  expect(notice.x).toBeGreaterThanOrEqual(0);
  expect(notice.x + notice.width).toBeLessThanOrEqual(size.width);
}

async function join(
  browser: Browser,
  slug: string,
  name: string,
  viewport = { width: 1440, height: 900 },
  sockets: string[] = [],
): Promise<Page> {
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  page.on('websocket', (ws) => sockets.push(ws.url()));
  await page.addInitScript((n) => {
    sessionStorage.setItem('nook:display-name', n);
    // Every status the top bar shows, in order, with repeats collapsed.
    const log: string[] = [];
    Object.assign(window, { __statusLog: log });
    new MutationObserver(() => {
      const status = document.querySelector('header [data-status]')?.getAttribute('data-status');
      if (status && log.at(-1) !== status) log.push(status);
    }).observe(document, { subtree: true, childList: true, attributes: true });
  }, name);
  await page.goto(`/b/${slug}`);
  // The pill, or on phones the dot beside the title.
  await expect(page.locator('header [data-status="live"]:visible')).toHaveCount(1, {
    timeout: 20_000,
  });
  return page;
}

const count = async (page: Page) => (await boardObjects(page)).length;
const textLength = async (page: Page, id: string) =>
  page.evaluate(
    (target) =>
      (window as unknown as HookedWindow).__nookTest.objects().find((o) => o.id === target)?.text
        ?.length,
    id,
  );

async function addNoteWithTool(page: Page) {
  await tools(page).getByRole('button', { name: 'Sticky note', exact: true }).click();
  const box = await board(page).boundingBox();
  if (!box) throw new Error('board not visible');
  await page.mouse.click(box.x + 500, box.y + 400);
  await page.keyboard.press('Escape');
}

/** A board doc of `notes` empty notes far off screen, plus `fillers` meta strings. */
function seedDoc(notes: number, fillers: number[]): Y.Doc {
  const doc = new Y.Doc();
  const objects = getObjectsMap(doc);
  const ids = addNotes(doc, new Array<number>(notes).fill(0));
  doc.transact(() => ids.forEach((id) => objects.get(id)?.set('x', 60_000)));
  const meta = doc.getMap(META_KEY);
  fillers.forEach((length, i) => meta.set(`filler-${i}`, 'm'.repeat(length)));
  return doc;
}

/**
 * A stored board of `notes` empty notes, padded with meta strings (which nothing
 * renders) to within a few hundred bytes of `bytes` when given.
 */
async function seededBoard({ notes = 0, bytes = 0 } = {}): Promise<string> {
  const slug = await createBoard();
  const size = (fillers: number[]) => Y.encodeStateAsUpdate(seedDoc(notes, fillers)).byteLength;
  const fillers: number[] = [];
  if (bytes > 0) {
    const base = size([]);
    const perFiller = size([MAX_TEXT_LENGTH, MAX_TEXT_LENGTH]) - size([MAX_TEXT_LENGTH]);
    const overhead = perFiller - MAX_TEXT_LENGTH;
    fillers.push(
      ...new Array<number>(Math.floor((bytes - base) / perFiller)).fill(MAX_TEXT_LENGTH),
    );
    // Leave room for the last, shorter filler and its own overhead.
    while (size(fillers) + overhead + 1 > bytes) fillers.pop();
    fillers.push(bytes - size(fillers) - overhead);
  }
  const state = Y.encodeStateAsUpdate(seedDoc(notes, fillers));
  if (bytes > 0) expect(Math.abs(state.byteLength - bytes)).toBeLessThan(500);
  await storeUpdate(slug, state);
  return slug;
}

test('text: 10,000 characters reach the other participant, one more is refused with a toast', async ({
  browser,
}) => {
  const slug = await createBoard();
  const [alice, bob] = [await join(browser, slug, 'Alice'), await join(browser, slug, 'Bob')];
  const [note] = await alice.evaluate(
    (max) => (window as unknown as HookedWindow).__nookTest.addNotesUnchecked([max - 1]),
    MAX_TEXT_LENGTH,
  );
  if (!note) throw new Error('no note');
  const insert = (text: string) =>
    alice.evaluate(
      ([target, t]) =>
        (window as unknown as HookedWindow).__nookTest.insertTextUnchecked(target ?? '', t ?? ''),
      [note, text],
    );

  await insert('a');
  await expect.poll(() => textLength(bob, note)).toBe(MAX_TEXT_LENGTH);
  await insert('b');

  await expect(alice.getByRole('alert')).toHaveText(
    'Text can be up to 10,000 characters. Your latest change wasn’t saved.',
  );
  // The sender rolls back to what was saved (#148).
  await expect.poll(() => textLength(alice, note)).toBe(MAX_TEXT_LENGTH);
  await bob.waitForTimeout(1_000);
  expect(await textLength(bob, note)).toBe(MAX_TEXT_LENGTH);
  await expect(bob.getByRole('alert')).toHaveCount(0);
  expect(getObjectText(await storedBoard(slug), note)?.toString()).toHaveLength(MAX_TEXT_LENGTH);
  await Promise.all([alice.context().close(), bob.context().close()]);
});

test('stroke points: 2,000 reach the other participant, one more is refused with a toast', async ({
  browser,
}) => {
  const slug = await createBoard();
  const [alice, bob] = [await join(browser, slug, 'Alice'), await join(browser, slug, 'Bob')];
  const stroke = (points: number) =>
    alice.evaluate(
      (n) => (window as unknown as HookedWindow).__nookTest.addStrokeUnchecked(n),
      points,
    );
  const ids = async (page: Page) => (await boardObjects(page)).map((o) => o.id);

  const full = await stroke(MAX_STROKE_POINTS);
  await expect.poll(() => ids(bob)).toEqual([full]);
  await stroke(MAX_STROKE_POINTS + 1);

  await expect(alice.getByRole('alert')).toHaveText(
    'Strokes can have up to 2,000 points. Your latest change wasn’t saved.',
  );
  await expect.poll(() => ids(alice)).toEqual([full]);
  await alice.context().close();
  await bob.waitForTimeout(1_000);
  expect(await ids(bob)).toEqual([full]);
  expect([...getObjectsMap(await storedBoard(slug)).keys()]).toEqual([full]);
  await bob.context().close();
});

test('message budget: a burst of hundreds of frames is closed with 4429 and a toast', async ({
  browser,
}) => {
  const slug = await createBoard();
  const alice = await join(browser, slug, 'Alice');
  const [note] = await alice.evaluate(() =>
    (window as unknown as HookedWindow).__nookTest.addNotesUnchecked([0]),
  );
  await expect(pill(alice)).toHaveText('Live');

  // One transaction, and so one frame, per character: past the 400-frame burst.
  await alice.evaluate((id) => {
    const hooks = (window as unknown as HookedWindow).__nookTest;
    for (let i = 0; i < 600; i++) hooks.insertTextUnchecked(id ?? '', 'x');
  }, note);

  await expect(alice.getByRole('alert')).toHaveText('Too many changes at once. Reconnecting…');
  // Nothing is lost: the reconnect's handshake sends every character in one frame.
  await expect
    .poll(async () => getObjectText(await storedBoard(slug), note ?? '')?.length)
    .toBe(600);
  await alice.context().close();
});

test('objects: two participants fill the board to 5,000 together, and the next note is refused', async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const slug = await seededBoard({ notes: MAX_OBJECTS - 2 });
  const [alice, bob] = [await join(browser, slug, 'Alice'), await join(browser, slug, 'Bob')];
  await expect.poll(() => count(alice)).toBe(MAX_OBJECTS - 2);

  // Both place a note at once, each on a board with room for one: both fit.
  await Promise.all([addNoteWithTool(alice), addNoteWithTool(bob)]);
  await expect.poll(() => count(alice)).toBe(MAX_OBJECTS);
  await expect.poll(() => count(bob)).toBe(MAX_OBJECTS);

  // The tool itself refuses a 5,001st note.
  await addNoteWithTool(alice);
  await expect(alice.getByRole('alert')).toHaveText(
    'This board is full: it holds up to 5,000 objects.',
  );
  // A client that skips that check is refused by the gateway.
  await alice.evaluate(() => (window as unknown as HookedWindow).__nookTest.addNotesUnchecked([1]));
  await expect(
    alice.getByRole('alert').filter({ hasText: 'Your latest change wasn’t saved.' }),
  ).toHaveText(
    'This board is full: it holds up to 5,000 objects. Your latest change wasn’t saved.',
  );
  await expect.poll(() => count(alice)).toBe(MAX_OBJECTS);
  await bob.waitForTimeout(1_000);
  expect(await count(bob)).toBe(MAX_OBJECTS);
  expect(getObjectsMap(await storedBoard(slug)).size).toBe(MAX_OBJECTS);
  await Promise.all([alice.context().close(), bob.context().close()]);
});

test('message: one change over 1 MB is sent in pieces and reaches everyone (#147)', async ({
  browser,
}) => {
  const slug = await createBoard();
  const [alice, bob] = [await join(browser, slug, 'Alice'), await join(browser, slug, 'Bob')];

  // 110 notes of 10,000 characters in one transaction: one update of about 1.1 MB,
  // more than one frame may carry, made of objects that are each well within it.
  await alice.evaluate(
    (max) =>
      (window as unknown as HookedWindow).__nookTest.addNotesUnchecked(
        new Array<number>(110).fill(max),
      ),
    MAX_TEXT_LENGTH,
  );

  await expect.poll(() => count(bob), { timeout: 15_000 }).toBe(110);
  await expect.poll(async () => getObjectsMap(await storedBoard(slug)).size).toBe(110);
  await expect(alice.getByRole('alert')).toHaveCount(0);
  await expect(pill(alice)).toHaveText('Live');
  await Promise.all([alice.context().close(), bob.context().close()]);
});

test('message: a single object over 1 MB is refused (1009) with a toast and reaches no one', async ({
  browser,
}) => {
  const slug = await createBoard();
  const [alice, bob] = [await join(browser, slug, 'Alice'), await join(browser, slug, 'Bob')];
  const [note] = await alice.evaluate(() =>
    (window as unknown as HookedWindow).__nookTest.addNotesUnchecked([0]),
  );
  await expect.poll(() => count(bob)).toBe(1);

  // One insert of 1.1 million characters: one Yjs item, which no piece can split.
  await alice.evaluate(
    (id) =>
      (window as unknown as HookedWindow).__nookTest.insertTextUnchecked(
        id ?? '',
        'x'.repeat(1_100_000),
      ),
    note,
  );

  await expect(alice.getByRole('alert')).toHaveText(
    'That change is too big to send. Your latest change wasn’t saved.',
  );
  await expect.poll(() => textLength(alice, note ?? '')).toBe(0);
  await bob.waitForTimeout(1_000);
  expect(await textLength(bob, note ?? '')).toBe(0);
  expect(getObjectText(await storedBoard(slug), note ?? '')?.length).toBe(0);
  await Promise.all([alice.context().close(), bob.context().close()]);
});

test('snapshot: a change past 20 MB makes the board read-only for its sender, who rolls it back and keeps receiving without resending it', async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const slug = await seededBoard({ bytes: MAX_SNAPSHOT_BYTES - 3_000 });
  const [alice, bob] = [await join(browser, slug, 'Alice'), await join(browser, slug, 'Bob')];
  await expect(tools(alice)).toBeVisible();
  const sockets: string[] = [];
  alice.on('websocket', (ws) => sockets.push(ws.url()));
  // From now on the gateway's frames on each new socket reach Alice 1.5 s after it
  // opens, past the 1 s grace, as on a loaded machine: the fetch after the refusal
  // shows Reconnecting, and the doc it hands over must not show it again (#242).
  await alice.context().routeWebSocket(/\/api\/sync\//, (ws) => {
    const server = ws.connectToServer();
    let tail = new Promise((resolve) => setTimeout(resolve, 1_500));
    server.onMessage((message) => {
      tail = tail.then(() => ws.send(message)).catch(() => undefined);
    });
  });

  await alice.evaluate(() =>
    (window as unknown as HookedWindow).__nookTest.addNotesUnchecked([5_000]),
  );

  await expect(alice.getByRole('alert')).toHaveText(
    'This board has reached its size limit, so it’s read-only now.',
  );
  await expect(tools(alice)).toBeHidden();
  const refusedAt = (await statusLog(alice)).length;
  // One receive-only reconnect that fetches the board without the refused change, and
  // one for the doc it fetched (#148), which the gateway keeps: no refusal loop. A
  // client that resent its change would reconnect after 1, 2, 4 and 8 s.
  await alice.waitForTimeout(15_000);
  expect(sockets).toHaveLength(2);
  await expect(pill(alice)).toHaveText('Live');
  // The pill doesn't flip: at most the one reconnect shows, and never Offline.
  const since = (await statusLog(alice)).slice(refusedAt);
  expect(since.filter((status) => status === 'reconnecting').length).toBeLessThanOrEqual(1);
  expect(since).not.toContain('offline');
  // Others' changes still arrive, and the refused note is gone from the sender too.
  await bob.evaluate(() => (window as unknown as HookedWindow).__nookTest.addNotesUnchecked([10]));
  await expect.poll(() => count(alice)).toBe(1);
  expect(await count(bob)).toBe(1);
  expect(getObjectsMap(await storedBoard(slug)).size).toBe(1);
  await expect(tools(bob)).toBeVisible();

  // The toast stays until dismissed, well past an error toast's 6 s, with no new refusal
  // to show it again.
  await expect(alice.getByRole('alert')).toHaveText(/read-only now/);
  // Once it is dismissed, the read-only state still says so.
  await alice.getByRole('alert').getByRole('button', { name: 'Dismiss' }).click();
  await expect(alice.getByRole('alert')).toHaveCount(0);
  await expectReadOnly(alice);
  await expect(readOnlyNotice(bob)).toHaveCount(0);

  // The offline copy holds what was saved, not the refused note: a reload, on a board
  // still under the limit, sends nothing that is refused.
  await alice.reload();
  await expect(pill(alice)).toHaveText('Live');
  await alice.waitForTimeout(3_000);
  await expect(alice.getByRole('alert')).toHaveCount(0);
  expect(await count(alice)).toBe(1);
  expect(getObjectsMap(await storedBoard(slug)).size).toBe(1);
  await Promise.all([alice.context().close(), bob.context().close()]);
});

test('a joiner on a board already over 20 MB sees it read-only, with the notice, on a desktop and a phone', async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const slug = await seededBoard({ bytes: MAX_SNAPSHOT_BYTES + 1_000 });
  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 390, height: 844 },
  ]) {
    const sockets: string[] = [];
    const carol = await join(browser, slug, 'Carol', viewport, sockets);
    await expect(carol.getByRole('alert')).toHaveText(/read-only now/);
    await carol.getByRole('alert').getByRole('button', { name: 'Dismiss' }).click();
    await expectReadOnly(carol);
    // The refused socket, the fetch and the receive-only one it hands over to (#148),
    // and no more: the gateway keeps the last.
    await carol.waitForTimeout(5_000);
    expect(sockets).toHaveLength(3);
    await expect(carol.locator('header [data-status="live"]:visible')).toHaveCount(1);
    await carol.context().close();
  }
});
