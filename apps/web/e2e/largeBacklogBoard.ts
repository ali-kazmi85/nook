import {
  createObject,
  MAX_MESSAGE_BYTES,
  MAX_STROKE_POINTS,
  type NewBoardObject,
} from '@nook/shared';
import { expect, test, type Page } from '@playwright/test';
import * as Y from 'yjs';
import { boardObjects, boardPersisted } from './boardState';
import { createBoard, hasLocalDb, NO_DB_REASON, storedObjects } from './database';
import { expectStatus, joinBoard, joinLive, statusesSinceLive } from './participants';
import { click } from './selectionBoard';

/**
 * An offline backlog over the gateway's 1 MB frame limit syncs (#147, ADR-011): the
 * reconnect's step 2 goes out in pieces, each stored and relayed like any update.
 * QA on #24 found 40 pen strokes of 2,000 points (about 1.4 MB) stuck in IndexedDB
 * for good, the socket closed with 1009 on every reconnect.
 */

interface Hooks {
  createObjects(objects: NewBoardObject[]): string[];
}
type HookedWindow = Window & { __nookTest: Hooks };

const STROKES = 40;

/** `count` pen strokes of 2,000 points each, at fractional positions as the pen leaves them. */
export function penStrokes(count: number): NewBoardObject[] {
  return Array.from({ length: count }, (_, i) => ({
    type: 'stroke',
    x: 40 + i * 12,
    y: 60,
    rotation: 0,
    points: Array.from({ length: MAX_STROKE_POINTS * 2 }, (_, p) =>
      p % 2 ? Math.sin(p / 40 + i) * 80.123 : p * 0.1371,
    ),
    color: 'ink',
    width: 3,
  }));
}

/** The bytes these strokes take in the doc: what a reconnect's step 2 carries. */
export function docBytes(objects: NewBoardObject[]): number {
  const doc = new Y.Doc();
  for (const object of objects) createObject(doc, object);
  return Y.encodeStateAsUpdate(doc).byteLength;
}

/** Draws the strokes one at a time, each its own change, as the pen commits them. */
export async function drawStrokes(page: Page, strokes: NewBoardObject[]): Promise<void> {
  await page.evaluate((all) => {
    for (const stroke of all)
      (window as unknown as HookedWindow).__nookTest.createObjects([stroke]);
  }, strokes);
}

/** Selects the note at (300, 200) by clicking it, and clicks each color in turn. */
async function recolor(page: Page, ...colors: string[]): Promise<void> {
  await click(page, 400, 300);
  const bar = page.getByRole('toolbar', { name: 'Selection' });
  for (const color of colors) await bar.getByRole('button', { name: color, exact: true }).click();
  await page.keyboard.press('Escape');
}

const noteColor = async (page: Page, id: string) =>
  (await boardObjects(page)).find((object) => object.id === id)?.color;

export const strokeCount = async (page: Page) =>
  (await boardObjects(page)).filter((o) => o.type === 'stroke').length;

/** The tests, for Chromium and WebKit: QA reproduced the stuck backlog in both. */
export function describeLargeBacklog(): void {
  test.skip(!hasLocalDb && !process.env.CI, NO_DB_REASON);
  // One test at a time: the gateway allows 16 open sockets per IP.
  test.describe.configure({ mode: 'default' });

  test('40 strokes of 2,000 points drawn offline reach the other participant and the server on reconnect', async ({
    browser,
  }) => {
    test.setTimeout(90_000);
    const slug = await createBoard();
    const alice = await joinLive(browser, slug, 'Alice');
    const bob = await joinLive(browser, slug, 'Bob');

    await alice.context().setOffline(true);
    await expectStatus(alice, 'Offline', false);
    const strokes = penStrokes(STROKES);
    expect(docBytes(strokes)).toBeGreaterThan(MAX_MESSAGE_BYTES);
    await drawStrokes(alice, strokes);
    await boardPersisted(alice);
    expect(await strokeCount(bob)).toBe(0);

    await alice.context().setOffline(false);

    await expectStatus(alice, 'Live', false);
    await expect.poll(() => strokeCount(bob), { timeout: 20_000 }).toBe(STROKES);
    expect(await boardObjects(bob)).toEqual(await boardObjects(alice));
    await expect.poll(async () => (await storedObjects(slug)).length).toBe(STROKES);
    // Nothing was refused: no toast, and the pill came back Live and stayed there.
    await alice.waitForTimeout(2_000);
    await expect(alice.getByRole('alert')).toHaveCount(0);
    expect((await statusesSinceLive(alice)).at(-1)).toBe('live');
    await expectStatus(alice, 'Live', false);

    // Someone new loads it all from the server.
    const carol = await joinLive(browser, slug, 'Carol');
    await expect.poll(() => strokeCount(carol), { timeout: 20_000 }).toBe(STROKES);
    expect(await boardObjects(carol)).toEqual(await boardObjects(alice));
    await Promise.all([alice, bob, carol].map((page) => page.context().close()));
  });

  test('a backlog left in the offline cache by an earlier page syncs when the board opens again', async ({
    browser,
  }) => {
    test.setTimeout(90_000);
    const slug = await createBoard();
    const bob = await joinLive(browser, slug, 'Bob');
    const earlier = await joinLive(browser, slug, 'Alice');
    const context = earlier.context();

    await context.setOffline(true);
    await expectStatus(earlier, 'Offline', false);
    await drawStrokes(earlier, penStrokes(STROKES));
    await boardPersisted(earlier);
    await earlier.close();
    await context.setOffline(false);
    expect(await strokeCount(bob)).toBe(0);

    // A new tab: it asks for no name only if it has one, as Alice's tab had.
    await context.addInitScript(() => sessionStorage.setItem('nook:display-name', 'Alice'));
    const alice = await context.newPage();
    await alice.goto(`/b/${slug}`);
    await expectStatus(alice, 'Live', false);

    await expect.poll(() => strokeCount(bob), { timeout: 20_000 }).toBe(STROKES);
    await expect.poll(async () => (await storedObjects(slug)).length).toBe(STROKES);
    await expect(alice.getByRole('alert')).toHaveCount(0);
    const carol = await joinBoard(browser, slug);
    await expect.poll(() => strokeCount(carol), { timeout: 20_000 }).toBe(STROKES);
    await Promise.all([bob, alice, carol].map((page) => page.context().close()));
  });

  test('a note recolored twice offline, then strokes, then recolored again, syncs when the board opens again', async ({
    browser,
  }) => {
    test.setTimeout(90_000);
    const slug = await createBoard();
    const bob = await joinLive(browser, slug, 'Bob');
    const [id = ''] = await bob.evaluate(
      (note) => (window as unknown as HookedWindow).__nookTest.createObjects([note]),
      {
        type: 'sticky',
        x: 300,
        y: 200,
        w: 200,
        h: 200,
        rotation: 0,
        text: 'N',
        color: 'butter',
        fontSize: 18,
      } satisfies NewBoardObject,
    );
    const earlier = await joinLive(browser, slug, 'Alice');
    await expect.poll(() => noteColor(earlier, id)).toBe('butter');
    const context = earlier.context();

    // QA round 2: the two recolors merge into one struct in the doc, and every piece
    // was refused as invalid-object on each reconnect.
    await context.setOffline(true);
    await expectStatus(earlier, 'Offline', false);
    await recolor(earlier, 'Peach', 'Sky');
    await drawStrokes(
      earlier,
      penStrokes(STROKES).map((stroke) => ({ ...stroke, x: stroke.x + 2_000 })),
    );
    await recolor(earlier, 'Sage');
    expect(await noteColor(earlier, id)).toBe('sage');
    await boardPersisted(earlier);
    await earlier.close();
    await context.setOffline(false);

    await context.addInitScript(() => sessionStorage.setItem('nook:display-name', 'Alice'));
    const alice = await context.newPage();
    await alice.goto(`/b/${slug}`);
    await expectStatus(alice, 'Live', false);

    await expect.poll(() => strokeCount(bob), { timeout: 20_000 }).toBe(STROKES);
    await expect.poll(() => noteColor(bob, id)).toBe('sage');
    await expect
      .poll(async () => (await storedObjects(slug)).find((object) => object.id === id)?.color)
      .toBe('sage');
    expect((await storedObjects(slug)).length).toBe(STROKES + 1);
    await alice.waitForTimeout(2_000);
    await expect(alice.getByRole('alert')).toHaveCount(0);
    await expectStatus(alice, 'Live', false);
    const carol = await joinBoard(browser, slug);
    await expect.poll(() => strokeCount(carol), { timeout: 20_000 }).toBe(STROKES);
    expect(await boardObjects(carol)).toEqual(await boardObjects(bob));
    await Promise.all([bob, alice, carol].map((page) => page.context().close()));
  });
}
