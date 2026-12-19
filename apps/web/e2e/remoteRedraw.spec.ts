import { expect, test, type Page } from '@playwright/test';
import { coreColors, createObject, noteColors, type NewBoardObject } from '@nook/shared';
import { boardObjects } from './boardState';
import { countLayerDraws, layerCount, layerDraws, layerShapes, objectPixel } from './objectLayers';
import { penStrokes } from './largeBacklogBoard';
import { createRelay } from './relayStub';
import { click, note, onBoard } from './selectionBoard';

/**
 * A remote change redraws only the layer of recently changed objects (#177), and the
 * board still looks the same: two (or three) participants, each in their own browser
 * context, synced through a relay (`relayStub.ts`).
 */

const rgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const BUTTER = [...rgb(noteColors.butter), 255];
const INK = [...rgb(coreColors.ink), 255];

/** A straight stroke of ink, `length` long, going right from (x, y). */
const line = (x: number, y: number, length: number): NewBoardObject => ({
  type: 'stroke',
  x,
  y,
  rotation: 0,
  points: Array.from({ length: 41 }, (_, i) => [(i * length) / 40, 0]).flat(),
  color: 'ink',
  width: 8,
});

/** A board of 40 heavy strokes, away from where the tests' notes go. */
function seedHeavyBoard(doc: Parameters<typeof createObject>[0]): void {
  for (const stroke of penStrokes(40)) createObject(doc, { ...stroke, x: stroke.x + 700 });
}

async function drawnObjects(page: Page) {
  return (await boardObjects(page)).length;
}

/** Drags with the mouse from one board point to another, waiting on `between` halfway. */
async function dragInTwo(
  page: Page,
  from: [number, number],
  to: [number, number],
  between: () => Promise<void>,
) {
  const start = await onBoard(page, ...from);
  const end = await onBoard(page, ...to);
  const mid = { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 };
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(mid.x, mid.y, { steps: 4 });
  await between();
  await page.mouse.move(end.x, end.y, { steps: 8 });
  await page.mouse.up();
}

test('a new remote note and its moves redraw only the live layer', async ({ browser }) => {
  const relay = createRelay('redraw-new');
  seedHeavyBoard(relay.doc);
  const bob = await relay.join(browser, 'Bob');
  const alice = await relay.join(browser, 'Alice');
  await expect.poll(() => drawnObjects(bob)).toBe(40);
  await countLayerDraws(bob);

  await alice.evaluate(
    (object) =>
      (
        window as unknown as { __nookTest: { createObjects(o: unknown[]): string[] } }
      ).__nookTest.createObjects([object]),
    note(100, 100),
  );
  await expect.poll(() => objectPixel(bob, 200, 200)).toEqual(BUTTER);
  // Alice moves it about: every step reaches Bob as its own update.
  await click(alice, 200, 200);
  await dragInTwo(alice, [200, 200], [300, 350], async () => {
    await expect.poll(async () => (await boardObjects(bob))[40]?.x).not.toBe(100);
  });
  await expect.poll(async () => (await boardObjects(bob))[40]?.x).toBe(200);
  await expect.poll(() => objectPixel(bob, 300, 350)).toEqual(BUTTER);

  const draws = await layerDraws(bob);
  expect(draws.live).toBeGreaterThan(1);
  expect(draws.settled).toBe(0);
  expect(await layerShapes(bob, 'Line')).toEqual({ settled: 40, live: 0 });
});

test('a remote change to a settled object redraws the settled layer once, then not again', async ({
  browser,
}) => {
  const relay = createRelay('redraw-old');
  const id = createObject(relay.doc, note(100, 100));
  seedHeavyBoard(relay.doc);
  const bob = await relay.join(browser, 'Bob');
  const alice = await relay.join(browser, 'Alice');
  await expect.poll(() => drawnObjects(bob)).toBe(41);
  await countLayerDraws(bob);

  await click(alice, 200, 200);
  await dragInTwo(alice, [200, 200], [300, 350], async () => {
    // The note leaves the settled layer with its first move.
    await expect.poll(async () => (await layerShapes(bob, 'Rect')).live).toBe(1);
    await expect.poll(async () => (await layerDraws(bob)).settled).toBeGreaterThan(0);
    await countLayerDraws(bob);
  });
  await expect
    .poll(async () => (await boardObjects(bob)).find((object) => object.id === id)?.x)
    .toBe(200);
  await expect.poll(() => objectPixel(bob, 300, 350)).toEqual(BUTTER);
  const draws = await layerDraws(bob);
  expect(draws.live).toBeGreaterThan(1);
  expect(draws.settled).toBe(0);
});

test('a note changed remotely under a stroke stays under it', async ({ browser }) => {
  const relay = createRelay('redraw-order');
  createObject(relay.doc, note(100, 100));
  createObject(relay.doc, line(50, 200, 300));
  // Too much to arrive live: Bob's board loads all settled.
  seedHeavyBoard(relay.doc);
  const bob = await relay.join(browser, 'Bob');
  const alice = await relay.join(browser, 'Alice');
  await expect.poll(() => drawnObjects(bob)).toBe(42);
  expect(await layerShapes(bob, 'Line')).toEqual({ settled: 41, live: 0 });
  await expect.poll(() => objectPixel(bob, 150, 200)).toEqual(INK);

  // Alice moves the note a little (by a corner the stroke doesn't cross).
  await click(alice, 120, 120);
  await dragInTwo(alice, [120, 120], [160, 140], async () => {});
  await expect.poll(async () => (await boardObjects(bob))[0]?.x).toBe(140);
  await expect.poll(() => objectPixel(bob, 250, 250)).toEqual(BUTTER);
  // On Bob's screen the stroke is still over the note: it went live with it.
  expect(await objectPixel(bob, 250, 200)).toEqual(INK);
  expect(await layerShapes(bob, 'Line')).toEqual({ settled: 40, live: 1 });
});

test('remote moves and deletes of settled objects leave nothing behind', async ({ browser }) => {
  const relay = createRelay('redraw-gone');
  const moving = createObject(relay.doc, note(100, 100));
  const deleted = createObject(relay.doc, note(100, 450));
  seedHeavyBoard(relay.doc);
  const bob = await relay.join(browser, 'Bob');
  const alice = await relay.join(browser, 'Alice');
  await expect.poll(() => drawnObjects(bob)).toBe(42);
  await expect.poll(() => objectPixel(bob, 200, 550)).toEqual(BUTTER);

  await click(alice, 200, 200);
  await dragInTwo(alice, [200, 200], [500, 250], async () => {});
  await expect
    .poll(async () => (await boardObjects(bob)).find((object) => object.id === moving)?.x)
    .toBe(400);
  await expect.poll(() => objectPixel(bob, 150, 150)).toEqual([0, 0, 0, 0]);
  await expect.poll(() => objectPixel(bob, 550, 200)).toEqual(BUTTER);

  await click(alice, 200, 550);
  await alice.keyboard.press('Delete');
  await expect
    .poll(async () => (await boardObjects(bob)).some((object) => object.id === deleted))
    .toBe(false);
  await expect.poll(() => objectPixel(bob, 200, 550)).toEqual([0, 0, 0, 0]);
  await expect.poll(() => objectPixel(bob, 550, 200)).toEqual(BUTTER);
});

test('drafts, remote selections and the local selection fit in five layers', async ({
  browser,
}) => {
  const relay = createRelay('redraw-layers');
  createObject(relay.doc, note(100, 100));
  createObject(relay.doc, note(400, 100));
  const bob = await relay.join(browser, 'Bob');
  const alice = await relay.join(browser, 'Alice');
  const carol = await relay.join(browser, 'Carol');
  await expect.poll(() => drawnObjects(bob)).toBe(2);

  await click(bob, 200, 200);
  await click(alice, 500, 200);
  await carol.keyboard.press('p');
  const pen = await onBoard(carol, 200, 500);
  await carol.mouse.move(pen.x, pen.y);
  await carol.mouse.down();
  await carol.mouse.move(pen.x + 200, pen.y + 50, { steps: 10 });

  const overlays = () =>
    bob.evaluate(() => {
      const stage = (window as unknown as { Konva: { stages: { find(s: string): unknown[] }[] } })
        .Konva.stages[0];
      return {
        drafts: stage?.find('.drafts').length ?? 0,
        outlines: stage?.find('.remote-selections').length ?? 0,
      };
    });
  await expect.poll(overlays).toEqual({ drafts: 1, outlines: 1 });
  await expect(bob.getByRole('toolbar', { name: 'Selection' })).toBeVisible();
  expect(await layerCount(bob)).toBeLessThanOrEqual(5);
  await carol.mouse.up();
});

test('a small board opens, and reopens, with every object settled', async ({ browser }) => {
  const relay = createRelay('redraw-load');
  for (const x of [100, 400, 700]) createObject(relay.doc, note(x, 100));
  const bob = await relay.join(browser, 'Bob');
  await expect.poll(() => drawnObjects(bob)).toBe(3);
  expect(await layerShapes(bob, 'Rect')).toEqual({ settled: 3, live: 0 });

  // Reopened: the offline cache loads first, then the first sync.
  await bob.reload();
  await expect(bob.getByRole('banner').getByRole('status')).toHaveText('Live');
  await expect.poll(() => drawnObjects(bob)).toBe(3);
  expect(await layerShapes(bob, 'Rect')).toEqual({ settled: 3, live: 0 });
  await expect.poll(() => objectPixel(bob, 200, 200)).toEqual(BUTTER);
});
