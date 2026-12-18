import { participantColors } from '@nook/shared';
import { expect, type Page } from '@playwright/test';
import { Awareness, encodeAwarenessUpdate } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { presence, receivePresence } from './penBoard';
import { board, onBoard, openBoard, seed } from './selectionBoard';

/** Helpers for the live cursor tests (#21), shared by Chromium and WebKit. */

interface Camera {
  x: number;
  y: number;
  zoom: number;
}
type CameraWindow = Window & { __nookTest: { camera(): Camera } };

const camera = (page: Page) =>
  page.evaluate(() => (window as unknown as CameraWindow).__nookTest.camera());

/** Someone else's cursor, by name. */
export const cursorOf = (page: Page, name: string) =>
  page.locator(`[data-remote-cursor="${name}"]`);

/** Where a remote cursor's tip is drawn, relative to the board. */
export const cursorPoint = (page: Page, name: string) =>
  cursorOf(page, name).evaluate((el) => {
    const matrix = new DOMMatrix(getComputedStyle(el).transform);
    return { x: Math.round(matrix.e), y: Math.round(matrix.f) };
  });

/**
 * The pointer goes out as world coordinates while it is over the canvas and is withdrawn
 * when it leaves; someone else's cursor is drawn where they point, through pans and
 * zooms, with their name, and goes when their pointer leaves.
 */
export async function expectCursorsBothWays(page: Page) {
  await openBoard(page, 'presence');
  await expect(page.getByRole('banner').getByRole('status')).toHaveText('Live');

  const at = await onBoard(page, 300, 200);
  await page.mouse.move(at.x, at.y, { steps: 3 });
  await expect.poll(async () => (await presence(page))?.cursor).toEqual({ x: 300, y: 200 });
  expect(await presence(page)).toMatchObject({ name: 'Ali', color: participantColors[1] });
  await page.getByRole('banner').hover();
  await expect.poll(async () => (await presence(page))?.cursor).toBeNull();

  const omar = new Awareness(new Y.Doc());
  try {
    const send = () => receivePresence(page, encodeAwarenessUpdate(omar, [omar.clientID]));
    omar.setLocalState({
      participantId: 'e2e-omar',
      name: 'Omar',
      color: participantColors[2],
      cursor: { x: 400, y: 300 },
    });
    await send();
    await expect(cursorOf(page, 'Omar')).toHaveText('Omar');
    await expect.poll(() => cursorPoint(page, 'Omar')).toEqual({ x: 400, y: 300 });

    await page.getByRole('button', { name: 'Zoom in' }).click();
    const view = await camera(page);
    expect(view.zoom).toBeGreaterThan(1);
    await expect
      .poll(() => cursorPoint(page, 'Omar'))
      .toEqual({
        x: Math.round(view.x + 400 * view.zoom),
        y: Math.round(view.y + 300 * view.zoom),
      });

    omar.setLocalStateField('cursor', null);
    await send();
    await expect(cursorOf(page, 'Omar')).toHaveCount(0);
    await expect(board(page)).toBeVisible();
  } finally {
    omar.destroy();
  }
}

interface KonvaRect {
  getAttrs(): Record<string, unknown>;
  getClientRect(): Box;
  getAbsoluteTransform(): { point(p: { x: number; y: number }): { x: number; y: number } };
}
interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}
type KonvaWindow = Window & {
  Konva: {
    stages: { getLayers(): { getAttrs(): { name?: string }; find(s: string): KonvaRect[] }[] }[];
  };
};

/**
 * Others' selection outlines (#22): stroke color, box and the (turned) top-right corner
 * of the rect, on the board in screen pixels, as Konva draws them.
 */
export const remoteOutlines = (page: Page) =>
  page.evaluate(() => {
    const layers = (window as unknown as KonvaWindow).Konva.stages[0]?.getLayers() ?? [];
    const layer = layers.find((candidate) => candidate.getAttrs().name === 'remote-selections');
    return (layer?.find('Rect') ?? []).map((rect) => ({
      color: String(rect.getAttrs().stroke),
      box: rect.getClientRect(),
      topRight: rect.getAbsoluteTransform().point({ x: Number(rect.getAttrs().width), y: 0 }),
    }));
  });

export const editingTag = (page: Page, name: string) =>
  page.locator(`[data-remote-editing="${name}"]`);

/**
 * Someone else's selection is outlined in their color and their text edit tagged above
 * the object (#22, RT-05), both following the view; a long name gives way to "is
 * editing", and both go when they deselect.
 */
export async function expectRemoteSelection(page: Page) {
  await openBoard(page, 'remote-selection');
  const [id] = await seed(page, [
    {
      type: 'sticky',
      x: 300,
      y: 250,
      w: 200,
      h: 200,
      rotation: 0,
      text: 'Plan',
      color: 'butter',
      fontSize: 16,
    },
  ]);
  const omar = new Awareness(new Y.Doc());
  const name = 'Omar Abdelrahman Al-Khwarizmi Jr';
  try {
    const send = () => receivePresence(page, encodeAwarenessUpdate(omar, [omar.clientID]));
    omar.setLocalState({
      participantId: 'e2e-omar',
      name,
      color: participantColors[2],
      selection: [id],
      editing: null,
    });
    await send();
    await expect.poll(() => remoteOutlines(page)).toHaveLength(1);
    const [outline] = await remoteOutlines(page);
    expect(outline?.color).toBe(participantColors[2]);
    // 4px out from the note on each side, plus half the 2px stroke.
    expect(outline?.box).toEqual({ x: 295, y: 245, width: 210, height: 210 });
    await expect(editingTag(page, name)).toHaveCount(0);

    omar.setLocalState({ ...omar.getLocalState(), selection: [], editing: id });
    await send();
    const tag = editingTag(page, name);
    await expect(tag).toBeVisible();
    await expect(tag).toContainText('is editing');
    const area = await board(page).boundingBox();
    const shown = await tag.boundingBox();
    const verb = await tag.getByText('is editing').boundingBox();
    if (!area || !shown || !verb) throw new Error('tag not visible');
    // Above the note's top-right corner, its long name cut short so "is editing" fits.
    expect(shown.y + shown.height).toBeLessThanOrEqual(area.y + 250);
    expect(Math.round(shown.x + shown.width)).toBe(Math.round(area.x + 504));
    expect(shown.width).toBeLessThanOrEqual(240);
    expect(verb.x + verb.width).toBeLessThanOrEqual(shown.x + shown.width);
    expect((await remoteOutlines(page)).map((o) => o.color)).toEqual([participantColors[2]]);

    await page.getByRole('button', { name: 'Zoom in' }).click();
    const view = await camera(page);
    expect(view.zoom).toBeGreaterThan(1);
    await expect
      .poll(async () => {
        const moved = await tag.boundingBox();
        return moved && Math.round(moved.x + moved.width - area.x);
      })
      .toBe(Math.round(view.x + 500 * view.zoom + 4));

    omar.setLocalState({ ...omar.getLocalState(), editing: null });
    await send();
    await expect(tag).toHaveCount(0);
    await expect.poll(() => remoteOutlines(page)).toEqual([]);
  } finally {
    omar.destroy();
  }
}

const TURNS = [30, 90, 180, -60] as const;

/**
 * Outlines follow turned objects and point-based ones (#22): a turned note is outlined
 * with its turn, an arrow whose points start left of and above its origin is outlined
 * around its points, and an "is editing" tag sits above a note at the outline's
 * top-right whatever its angle, never over the note.
 */
export async function expectTurnedOutlines(page: Page) {
  await openBoard(page, 'remote-selection-turned');
  const ids = await seed(page, [
    ...TURNS.map((rotation, i) => ({
      type: 'sticky' as const,
      x: 200 + i * 250,
      y: 300,
      w: 120,
      h: 80,
      rotation,
      text: 'Turned',
      color: 'butter' as const,
      fontSize: 16,
    })),
    {
      type: 'arrow',
      x: 1000,
      y: 500,
      rotation: 0,
      points: [-20, -10, 80, 40],
      color: 'ink',
      dashed: false,
      startArrowhead: false,
      endArrowhead: true,
    },
  ]);
  const arrowId = ids.at(-1);
  const omar = new Awareness(new Y.Doc());
  try {
    const send = () => receivePresence(page, encodeAwarenessUpdate(omar, [omar.clientID]));
    omar.setLocalState({
      participantId: 'e2e-omar',
      name: 'Omar',
      color: participantColors[2],
      selection: ids,
      editing: null,
    });
    await send();
    await expect.poll(() => remoteOutlines(page)).toHaveLength(ids.length);
    const outlines = await remoteOutlines(page);

    // The 30° note's top-right corner (320, 300) turned around (200, 300), then 4px
    // further out along the turned top and right edges.
    const turn = (30 * Math.PI) / 180;
    const [cos, sin] = [Math.cos(turn), Math.sin(turn)];
    const local = { x: 124, y: -4 };
    expect(outlines[0]?.topRight.x).toBeCloseTo(200 + local.x * cos - local.y * sin, 1);
    expect(outlines[0]?.topRight.y).toBeCloseTo(300 + local.x * sin + local.y * cos, 1);

    // The arrow's points span (980, 490) to (1080, 540): 4px out, plus half the stroke.
    expect(outlines.at(-1)?.box).toEqual({ x: 975, y: 485, width: 110, height: 60 });

    const area = await board(page).boundingBox();
    if (!area) throw new Error('board not visible');
    // The steep turns first: a tag at the outline's own corner would cover those notes.
    for (const rotation of [90, 180, -60, 30] as const) {
      const id = ids[TURNS.indexOf(rotation)];
      omar.setLocalState({ ...omar.getLocalState(), selection: [arrowId], editing: id });
      await send();
      await expect.poll(() => remoteOutlines(page)).toHaveLength(2);
      const box = (await remoteOutlines(page))[0]?.box;
      const tag = await editingTag(page, 'Omar').boundingBox();
      if (!box || !tag) throw new Error(`no outline or tag at ${rotation}°`);
      const bottom = tag.y + tag.height - area.y;
      const right = tag.x + tag.width - area.x;
      // Above the outline's top (the note starts 5px or more below it), right-aligned
      // to its right; the turned stroke reaches up to 1.5px past the anchor.
      expect(bottom, `tag bottom at ${rotation}°`).toBeLessThan(box.y + 4);
      expect(right, `tag right at ${rotation}°`).toBeGreaterThan(box.x + box.width - 1.5);
      expect(right, `tag right at ${rotation}°`).toBeLessThanOrEqual(box.x + box.width + 0.5);
    }
  } finally {
    omar.destroy();
  }
}
