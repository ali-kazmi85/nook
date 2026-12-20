import { expect, test } from '@playwright/test';
import { expectPressedWhileHeld, holdReactWorkWhenRailShows } from './lateEffects';
import { click, drag, objects, onBoard, openBoard } from './selectionBoard';

/**
 * Text and shapes (#16) in WebKit, which sizes textareas, moves focus on click and
 * fires blur differently from Chromium.
 */

test('a text box grows as you type and goes away if left empty (WebKit)', async ({ page }) => {
  await openBoard(page, 'shapes');
  await page.keyboard.press('t');
  await click(page, 300, 200);
  const editor = page.getByRole('textbox', { name: 'Text', exact: true });
  await expect(editor).toBeFocused();
  await page.keyboard.type('One');
  await expect.poll(() => objects(page)).toMatchObject([{ type: 'text', text: 'One' }]);
  const [oneLine] = await objects(page);
  await page.keyboard.press('Enter');
  await page.keyboard.type('Two');
  await expect
    .poll(async () => {
      const [grown] = await objects(page);
      return grown?.type === 'text' && oneLine?.type === 'text' ? grown.h / oneLine.h : 0;
    })
    .toBeCloseTo(2, 1);
  await click(page, 700, 500);
  await expect(editor).toHaveCount(0);

  await page.keyboard.press('t');
  await click(page, 300, 400);
  await expect(editor).toBeFocused();
  await click(page, 700, 500);
  await expect.poll(async () => (await objects(page)).length).toBe(1);
});

test('a dragged shape takes a label, then becomes a dashed ellipse (WebKit)', async ({ page }) => {
  await openBoard(page, 'shapes');
  await page.keyboard.press('r');
  await drag(page, [300, 200], [510, 276]);
  const at = await onBoard(page, 405, 238);
  await page.mouse.dblclick(at.x, at.y);
  const label = page.getByRole('textbox', { name: 'Shape label' });
  await expect(label).toBeFocused();
  await page.keyboard.type('A label long enough to wrap');
  const field = await label.boundingBox();
  if (!field) throw new Error('label editor not visible');
  expect(field.height).toBeCloseTo(45, 0);
  await page.keyboard.press('Escape');

  await click(page, 405, 238);
  const bar = page.getByRole('toolbar', { name: 'Selection' });
  await bar.getByRole('button', { name: 'Ellipse' }).click();
  await bar.getByRole('button', { name: 'Dashed' }).click();
  await expect
    .poll(() => objects(page))
    .toMatchObject([{ type: 'ellipse', dashed: true, text: 'A label long enough to wrap' }]);
});

test('a shortcut the moment the rail shows reaches the tools, even when effects run late (WebKit)', async ({
  page,
}) => {
  await holdReactWorkWhenRailShows(page);
  await openBoard(page, 'shapes');
  await page.keyboard.press('r');
  await expectPressedWhileHeld(page, 'r');
  await drag(page, [300, 200], [510, 276]);
  await expect.poll(() => objects(page)).toMatchObject([{ type: 'rect', w: 210, h: 76 }]);
  const at = await onBoard(page, 405, 238);
  await page.mouse.dblclick(at.x, at.y);
  await expect(page.getByRole('textbox', { name: 'Shape label' })).toBeFocused();
});
