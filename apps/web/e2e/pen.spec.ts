import { coreColors, participantColors } from '@nook/shared';
import { expect, test } from '@playwright/test';
import { Awareness, encodeAwarenessUpdate } from 'y-protocols/awareness';
import * as Y from 'yjs';
import {
  board,
  expectDrawThenErase,
  objects,
  onBoard,
  openBoard,
  presence,
  receivePresence,
  seed,
  stroke,
  strokeFills,
  strokes,
} from './penBoard';

/** Freehand pen and eraser (#15). */

/** The ink colors new strokes (clay) and the remote test stroke (blue) are drawn in. */
const CLAY = coreColors.clay;
const BLUE = participantColors[2];

test('the pen draws a stroke and the eraser removes it, leaving notes alone', async ({ page }) => {
  await expectDrawThenErase(page);
});

test('the stroke is drawn while dragging, shared as presence, and committed on release', async ({
  page,
}) => {
  await openBoard(page, 'pen-draft');
  await page.keyboard.press('p');
  const start = await onBoard(page, 300, 300);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x + 80, start.y + 40, { steps: 6 });
  await page.mouse.move(start.x + 160, start.y, { steps: 6 });

  // Mid-stroke: a draft on its own layer, broadcast through awareness, nothing in the doc.
  await expect.poll(async () => (await strokeFills(page)).drafts).toEqual([CLAY]);
  await expect
    .poll(async () => {
      const drawing = (await presence(page))?.drawing as { points: number[] } | undefined;
      return drawing?.points.length ?? 0;
    })
    .toBeGreaterThan(4);
  expect(await presence(page)).toMatchObject({ drawing: { color: 'clay', width: 3 } });
  expect(await strokes(page)).toEqual([]);

  await page.mouse.up();
  await expect.poll(() => strokes(page)).toHaveLength(1);
  await expect.poll(async () => (await strokeFills(page)).drafts).toBeNull();
  expect((await strokeFills(page)).objects).toEqual([CLAY]);
  expect(await presence(page)).toMatchObject({ drawing: null });

  const [drawn] = await strokes(page);
  if (drawn?.type !== 'stroke') throw new Error('no stroke');
  expect(drawn).toMatchObject({ x: 300, y: 300, rotation: 0, color: 'clay', width: 3 });
  expect(drawn.points.slice(0, 2)).toEqual([0, 0]);
  expect(drawn.points.slice(-2)).toEqual([160, 0]);
  expect(drawn).not.toHaveProperty('pressure');
});

test('a stroke released over the tool rail is still kept', async ({ page }) => {
  await openBoard(page, 'pen-rail');
  await page.keyboard.press('p');
  const start = await onBoard(page, 400, 400);
  const rail = await page.getByRole('toolbar', { name: 'Tools' }).boundingBox();
  if (!rail) throw new Error('no rail');
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(rail.x + rail.width / 2, rail.y + rail.height / 2, { steps: 10 });
  await page.mouse.up();
  await expect.poll(() => strokes(page)).toHaveLength(1);
  await expect.poll(async () => (await strokeFills(page)).drafts).toBeNull();
});

test('a pen with pressure stores it point by point', async ({ page }) => {
  await openBoard(page, 'pen-pressure');
  await page.keyboard.press('p');
  const start = await onBoard(page, 300, 300);
  // Playwright's mouse has no pressure, so a stylus is simulated with pointer events.
  await board(page)
    .locator('div:has(> .konvajs-content)')
    .evaluate((canvas, { x, y }) => {
      const send = (type: string, dx: number, pressure: number) =>
        canvas.dispatchEvent(
          new PointerEvent(type, {
            pointerId: 7,
            pointerType: 'pen',
            isPrimary: true,
            button: type === 'pointermove' ? -1 : 0,
            buttons: type === 'pointerup' ? 0 : 1,
            pressure,
            clientX: x + dx,
            clientY: y,
            bubbles: true,
            cancelable: true,
          }),
        );
      send('pointerdown', 0, 0.2);
      send('pointermove', 20, 0.5);
      send('pointermove', 40, 0.9);
      send('pointerup', 40, 0);
    }, start);
  await expect.poll(() => strokes(page)).toHaveLength(1);
  expect((await strokes(page))[0]).toMatchObject({
    points: [0, 0, 20, 0, 40, 0],
    pressure: [0.2, 0.5, 0.9],
  });
});

test('another participant’s stroke shows while they draw and goes when they finish', async ({
  page,
}) => {
  await openBoard(page, 'pen-remote');
  const them = new Awareness(new Y.Doc());
  try {
    const send = () => receivePresence(page, encodeAwarenessUpdate(them, [them.clientID]));
    them.setLocalState({
      name: 'Omar',
      drawing: { points: [100, 100, 200, 150, 300, 100], color: 'blue', width: 3 },
    });
    await send();
    await expect.poll(async () => (await strokeFills(page)).drafts).toEqual([BLUE]);
    // Seen, but not part of the board until they lift the pen.
    expect(await objects(page)).toEqual([]);

    them.setLocalStateField('drawing', null);
    await send();
    await expect.poll(async () => (await strokeFills(page)).drafts).toBeNull();
  } finally {
    them.destroy();
  }
});

test('the eraser catches a stroke crossed by a fast drag', async ({ page }) => {
  await openBoard(page, 'pen-fast');
  await seed(page, [stroke(200, 300)]);
  await page.keyboard.press('e');
  const from = await onBoard(page, 300, 200);
  const to = await onBoard(page, 300, 400);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  // One move event jumps right over the stroke.
  await page.mouse.move(to.x, to.y, { steps: 1 });
  await page.mouse.up();
  await expect.poll(() => strokes(page)).toEqual([]);
});

test('a missed eraser drag and a click away leave strokes alone', async ({ page }) => {
  await openBoard(page, 'pen-miss');
  await seed(page, [stroke(200, 300)]);
  await page.keyboard.press('e');
  const from = await onBoard(page, 150, 250);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + 300, from.y, { steps: 10 });
  await page.mouse.up();
  await page.mouse.click(from.x, from.y + 100);
  expect(await strokes(page)).toHaveLength(1);
});
