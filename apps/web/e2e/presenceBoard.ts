import { participantColors } from '@nook/shared';
import { expect, type Page } from '@playwright/test';
import { Awareness, encodeAwarenessUpdate } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { presence, receivePresence } from './penBoard';
import { board, onBoard, openBoard } from './selectionBoard';

/** Helpers for the live cursor tests (#21), shared by Chromium and WebKit. */

interface Camera {
  x: number;
  y: number;
  zoom: number;
}
type CameraWindow = Window & { __nookTest: { camera(): Camera } };

const camera = (page: Page) =>
  page.evaluate(() => (window as unknown as CameraWindow).__nookTest.camera());

const cursorOf = (page: Page, name: string) => page.locator(`[data-remote-cursor="${name}"]`);

/** Where a remote cursor's tip is drawn, relative to the board. */
const cursorPoint = (page: Page, name: string) =>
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
