import { expect, type Page } from '@playwright/test';
import type { BoardObject, NewBoardObject } from '@nook/shared';
import { board, objects, onBoard, openBoard, seed } from './selectionBoard';

/** Helpers for the pen and eraser tests (#15), shared by Chromium and WebKit. */

export { board, objects, onBoard, openBoard, seed };

interface PresenceHooks {
  presence(): Record<string, unknown> | null;
  receivePresence(update: number[]): void;
}

type PresenceWindow = Window & { __nookTest: PresenceHooks };

/** Konva's tree as the tests read it through `window.Konva`. */
interface KonvaNode {
  getAttrs(): Record<string, unknown>;
}
interface KonvaLayer extends KonvaNode {
  find(selector: string): KonvaNode[];
}
type KonvaWindow = Window & { Konva: { stages: { getLayers(): KonvaLayer[] }[] } };

export const presence = (page: Page) =>
  page.evaluate(() => (window as unknown as PresenceWindow).__nookTest.presence());

export const receivePresence = (page: Page, update: Uint8Array) =>
  page.evaluate(
    (bytes) => (window as unknown as PresenceWindow).__nookTest.receivePresence(bytes),
    [...update],
  );

/**
 * The filled stroke outlines (closed Konva lines) on each layer: the objects layer,
 * and `drafts`, the strokes still being drawn (absent when there are none).
 */
export function strokeFills(page: Page): Promise<{ objects: string[]; drafts: string[] | null }> {
  return page.evaluate(() => {
    const layers = (window as unknown as KonvaWindow).Konva.stages[0]?.getLayers() ?? [];
    const fills = (layer: KonvaLayer | undefined) =>
      layer
        ?.find('Line')
        .map((line) => line.getAttrs())
        .filter((attrs) => attrs.closed === true)
        .map((attrs) => String(attrs.fill));
    const drafts = layers.find((layer) => layer.getAttrs().name === 'drafts');
    // Layer 0 is the dot grid; layer 1 holds the board's objects.
    return { objects: fills(layers[1]) ?? [], drafts: fills(drafts) ?? null };
  });
}

/** A horizontal stroke from (x, y) to (x + 200, y), as the pen would leave it. */
export const stroke = (x: number, y: number): NewBoardObject => ({
  type: 'stroke',
  x,
  y,
  rotation: 0,
  points: Array.from({ length: 21 }, (_, i) => [i * 10, 0]).flat(),
  color: 'ink',
  width: 3,
});

export const strokes = async (page: Page): Promise<BoardObject[]> =>
  (await objects(page)).filter((object) => object.type === 'stroke');

/** Draws a zigzag with the mouse from board point (x, y) to (x + 180, y). */
export async function drawZigzag(page: Page, x: number, y: number) {
  const start = await onBoard(page, x, y);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  for (let i = 1; i <= 6; i++) {
    await page.mouse.move(start.x + i * 30, start.y + (i % 2) * 40, { steps: 4 });
  }
  await page.mouse.up();
}

/** Draws with the pen, then erases the stroke with the eraser while a note stays put. */
export async function expectDrawThenErase(page: Page) {
  await openBoard(page, 'pen');
  const [noteId] = await seed(page, [
    {
      type: 'sticky',
      x: 600,
      y: 150,
      w: 200,
      h: 200,
      rotation: 0,
      text: '',
      color: 'butter',
      fontSize: 16,
    },
  ]);

  await page.keyboard.press('p');
  await drawZigzag(page, 200, 200);
  await expect.poll(() => strokes(page)).toHaveLength(1);
  const [drawn] = await strokes(page);
  expect(drawn).toMatchObject({ type: 'stroke', x: 200, y: 200, color: 'clay' });

  // Sweep the eraser down through the stroke and on across the note.
  await page.keyboard.press('e');
  const from = await onBoard(page, 260, 120);
  const to = await onBoard(page, 700, 300);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x, from.y + 200, { steps: 10 });
  await page.mouse.move(to.x, to.y, { steps: 10 });
  await page.mouse.up();
  await expect.poll(() => strokes(page)).toEqual([]);
  expect((await objects(page)).map((object) => object.id)).toEqual([noteId]);
}
