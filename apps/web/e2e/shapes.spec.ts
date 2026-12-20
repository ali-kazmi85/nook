import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import type { BoardObject, NewBoardObject } from '@nook/shared';
import { expectPressedWhileHeld, holdReactWorkWhenRailShows } from './lateEffects';
import { objectPixel } from './objectLayers';
import { click, drag, objects, onBoard, openBoard, seed, selection } from './selectionBoard';

/** The text tool and the shape and arrow tools (#16). */

const rail = (page: Page) => page.getByRole('toolbar', { name: 'Tools' });
const toolButton = (page: Page, name: string) =>
  rail(page).getByRole('button', { name, exact: true });
const toolbar = (page: Page) => page.getByRole('toolbar', { name: 'Selection' });
const toolbarButton = (page: Page, name: string) =>
  toolbar(page).getByRole('button', { name, exact: true });
const textEditor = (page: Page) => page.getByRole('textbox', { name: 'Text', exact: true });
const labelEditor = (page: Page) => page.getByRole('textbox', { name: 'Shape label' });

async function only(page: Page, type: BoardObject['type']): Promise<BoardObject> {
  const found = (await objects(page)).filter((object) => object.type === type);
  expect(found).toHaveLength(1);
  return found[0] as BoardObject;
}

const landing: NewBoardObject = {
  type: 'rect',
  x: 300,
  y: 200,
  w: 210,
  h: 76,
  rotation: 0,
  text: 'Landing',
  color: 'ink',
  dashed: false,
};

test('the text tool adds a text box where you click and opens it for typing', async ({ page }) => {
  await openBoard(page, 'shapes');
  await page.keyboard.press('t');
  await expect(toolButton(page, 'Text')).toHaveAttribute('aria-pressed', 'true');
  await click(page, 300, 200);

  await expect(textEditor(page)).toBeFocused();
  await expect(toolButton(page, 'Select')).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.type('Onboarding flow, v2');
  await expect
    .poll(() => only(page, 'text'))
    .toMatchObject({ type: 'text', x: 300, text: 'Onboarding flow, v2', color: 'ink' });

  // A second line grows the box; the doc's height follows.
  const oneLine = await only(page, 'text');
  await page.keyboard.press('Enter');
  await page.keyboard.type('Draft');
  await expect
    .poll(async () => {
      const grown = await only(page, 'text');
      return grown.type === 'text' && oneLine.type === 'text' ? grown.h / oneLine.h : 0;
    })
    .toBeCloseTo(2, 1);

  await page.keyboard.press('Escape');
  await expect(textEditor(page)).toHaveCount(0);
  await expect.poll(() => only(page, 'text')).toMatchObject({ text: 'Onboarding flow, v2\nDraft' });
});

test('a text box left empty is removed when editing ends', async ({ page }) => {
  await openBoard(page, 'shapes');
  await page.keyboard.press('t');
  await click(page, 300, 200);
  await expect(textEditor(page)).toBeFocused();
  await expect.poll(() => objects(page)).toHaveLength(1);

  // Clicking away (blur) with nothing typed removes it.
  await click(page, 700, 500);
  await expect(textEditor(page)).toHaveCount(0);
  await expect.poll(() => objects(page)).toEqual([]);

  // So does Escape after typing only spaces.
  await page.keyboard.press('t');
  await click(page, 300, 200);
  await page.keyboard.type('   ');
  await page.keyboard.press('Escape');
  await expect.poll(() => objects(page)).toEqual([]);
});

test('double-clicking a text box edits it', async ({ page }) => {
  await openBoard(page, 'shapes');
  await seed(page, [
    {
      type: 'text',
      x: 300,
      y: 200,
      w: 240,
      h: 21,
      rotation: 0,
      text: 'Hello',
      color: 'ink',
      fontSize: 16,
    },
  ]);
  const at = await onBoard(page, 320, 210);
  await page.mouse.dblclick(at.x, at.y);
  await expect(textEditor(page)).toHaveValue('Hello');
  await page.keyboard.type(' there');
  await page.keyboard.press('Escape');
  await expect.poll(() => only(page, 'text')).toMatchObject({ text: 'Hello there' });
});

test('the rectangle tool drags out a rectangle, and shift makes a square', async ({ page }) => {
  await openBoard(page, 'shapes');
  await page.keyboard.press('r');
  await expect(toolButton(page, 'Rectangle')).toHaveAttribute('aria-pressed', 'true');
  await drag(page, [200, 150], [420, 250]);

  const rect = await only(page, 'rect');
  expect(rect).toMatchObject({ x: 200, y: 150, w: 220, h: 100, text: '', dashed: false });
  // Selected, with its toolbar, and the rail back on select.
  await expect.poll(() => selection(page)).toEqual([rect.id]);
  await expect(toolButton(page, 'Select')).toHaveAttribute('aria-pressed', 'true');
  // The toolbar can show up after the selection is reported (under load): wait for it.
  const names = () =>
    toolbar(page)
      .getByRole('button')
      .evaluateAll((buttons) => buttons.map((button) => button.getAttribute('aria-label')));
  await expect
    .poll(names)
    .toEqual(['Ink', 'Clay', 'Sage', 'Blue', 'Ellipse', 'Dashed', 'Duplicate', 'Delete']);

  await toolButton(page, 'Rectangle').click();
  const from = await onBoard(page, 600, 150);
  const to = await onBoard(page, 680, 330);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.keyboard.down('Shift');
  await page.mouse.move(to.x, to.y, { steps: 6 });
  await page.mouse.up();
  await page.keyboard.up('Shift');
  await expect
    .poll(async () => (await objects(page))[1])
    .toMatchObject({
      type: 'rect',
      x: 600,
      y: 150,
      w: 180,
      h: 180,
    });
});

test('the toolbar switches a shape to an ellipse and back, and toggles dashed', async ({
  page,
}) => {
  await openBoard(page, 'shapes');
  await page.keyboard.press('r');
  await drag(page, [200, 150], [420, 250]);
  const ellipse = toolbarButton(page, 'Ellipse');
  await expect(ellipse).toHaveAttribute('aria-pressed', 'false');

  await ellipse.click();
  await expect(ellipse).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => objects(page)).toMatchObject([{ type: 'ellipse', w: 220, h: 100 }]);

  await toolbarButton(page, 'Dashed').click();
  await expect(toolbarButton(page, 'Dashed')).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => objects(page)).toMatchObject([{ type: 'ellipse', dashed: true }]);

  await ellipse.click();
  await toolbarButton(page, 'Dashed').click();
  await expect.poll(() => objects(page)).toMatchObject([{ type: 'rect', dashed: false }]);
});

test('a shortcut the moment the rail shows reaches the tools, even when effects run late', async ({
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
  await expect(labelEditor(page)).toBeFocused();
});

test('double-clicking a shape edits its centred label', async ({ page }) => {
  await openBoard(page, 'shapes');
  await page.keyboard.press('r');
  await drag(page, [300, 200], [510, 276]);
  const at = await onBoard(page, 405, 238);
  await page.mouse.dblclick(at.x, at.y);
  await expect(labelEditor(page)).toBeFocused();
  await page.keyboard.type('Landing');
  // Clicking away ends editing and keeps the label.
  await click(page, 800, 500);
  await expect(labelEditor(page)).toHaveCount(0);
  await expect.poll(() => only(page, 'rect')).toMatchObject({ text: 'Landing' });

  // The label editor is centred in the shape.
  await page.mouse.dblclick(at.x, at.y);
  await expect(labelEditor(page)).toHaveValue('Landing');
  await expect(labelEditor(page)).toHaveCSS('text-align', 'center');
  const field = await labelEditor(page).boundingBox();
  if (!field) throw new Error('label editor not visible');
  expect(field.y + field.height / 2).toBeCloseTo(at.y, 0);
  await page.keyboard.press('Escape');
  await expect.poll(() => only(page, 'rect')).toMatchObject({ text: 'Landing' });
});

test('a label editor fits a label that wraps, and lines up with the drawn label', async ({
  page,
}) => {
  await openBoard(page, 'shapes');
  await seed(page, [{ ...landing, type: 'ellipse', text: 'Two lines of label text here' }]);
  const at = await onBoard(page, 405, 238);
  await page.mouse.dblclick(at.x, at.y);
  await expect(labelEditor(page)).toHaveValue('Two lines of label text here');
  const field = await labelEditor(page).boundingBox();
  if (!field) throw new Error('label editor not visible');
  // Two 18px lines at a 1.25 line height, centred in the 76px-high shape.
  expect(field.height).toBeCloseTo(45, 0);
  expect(field.y + field.height / 2).toBeCloseTo(at.y, 0);
  await expect(labelEditor(page)).toHaveCSS('font-size', '18px');
  await expect(labelEditor(page)).toHaveCSS('font-weight', '500');
});

test('the arrow tool drags from start to end; the toolbar makes it dashed or a line', async ({
  page,
}) => {
  await openBoard(page, 'shapes');
  await page.keyboard.press('a');
  await expect(toolButton(page, 'Arrow')).toHaveAttribute('aria-pressed', 'true');
  await drag(page, [200, 300], [400, 300]);

  const arrow = await only(page, 'arrow');
  expect(arrow).toMatchObject({
    x: 200,
    y: 300,
    points: [0, 0, 200, 0],
    dashed: false,
    startArrowhead: false,
    endArrowhead: true,
  });
  await expect.poll(() => selection(page)).toEqual([arrow.id]);
  await expect(toolButton(page, 'Select')).toHaveAttribute('aria-pressed', 'true');

  await toolbarButton(page, 'Dashed').click();
  await expect.poll(() => only(page, 'arrow')).toMatchObject({ dashed: true });
  await toolbarButton(page, 'Arrowhead').click();
  await expect(toolbarButton(page, 'Arrowhead')).toHaveAttribute('aria-pressed', 'false');
  await expect.poll(() => only(page, 'arrow')).toMatchObject({ endArrowhead: false });

  // A click with the arrow tool makes nothing and keeps the tool.
  await page.keyboard.press('Escape');
  await page.keyboard.press('a');
  await click(page, 600, 500);
  await expect.poll(async () => (await objects(page)).length).toBe(1);
  await expect(toolButton(page, 'Arrow')).toHaveAttribute('aria-pressed', 'true');
});

test('a shape drag released over the tool rail still creates the shape', async ({ page }) => {
  await openBoard(page, 'shapes');
  await page.keyboard.press('r');
  // Above the empty board's buttons (#18), which keep their presses.
  const start = await onBoard(page, 400, 200);
  const rail0 = await toolButton(page, 'Eraser').boundingBox();
  if (!rail0) throw new Error('rail not visible');
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(rail0.x + 10, rail0.y + 10, { steps: 8 });
  await page.mouse.up();
  await expect.poll(async () => (await objects(page)).length).toBe(1);
  await expect(toolButton(page, 'Select')).toHaveAttribute('aria-pressed', 'true');
});

/** Konva's tree as the tests read it through `window.Konva`. */
interface KonvaNode {
  getClassName(): string;
  getAttrs(): Record<string, unknown>;
}
type KonvaWindow = Window & {
  Konva: { stages: { find(selector: string): { find(selector: string): KonvaNode[] }[] }[] };
};

/** Attributes of the shapes on the object layers, by Konva class. */
function drawn(page: Page, className: string) {
  return page.evaluate((name) => {
    const layers = (window as unknown as KonvaWindow).Konva.stages[0]?.find('.objects') ?? [];
    return layers
      .flatMap((layer) => layer.find(name))
      .map((node) => {
        const attrs = node.getAttrs();
        return {
          points: attrs.points as number[] | undefined,
          dash: attrs.dash as number[] | undefined,
          stroke: attrs.stroke as string | undefined,
          strokeWidth: attrs.strokeWidth as number | undefined,
          fill: attrs.fill as string | undefined,
          closed: attrs.closed as boolean | undefined,
          cornerRadius: attrs.cornerRadius as number | undefined,
          text: attrs.text as string | undefined,
          fontSize: attrs.fontSize as number | undefined,
          fontStyle: attrs.fontStyle as string | undefined,
        };
      });
  }, className);
}

/** The flow from 02-board-active.png: Landing → Board, and a dashed arrow to Reconnect. */
const designFlow: NewBoardObject[] = [
  landing,
  { ...landing, x: 650, text: 'Board' },
  {
    type: 'arrow',
    x: 510,
    y: 245,
    rotation: 0,
    points: [0, 0, 126, 0],
    color: 'ink',
    dashed: false,
    startArrowhead: false,
    endArrowhead: true,
  },
  {
    type: 'arrow',
    x: 755,
    y: 280,
    rotation: 0,
    points: [0, 0, 0, 112],
    color: 'ink',
    dashed: true,
    startArrowhead: false,
    endArrowhead: true,
  },
  { ...landing, x: 650, y: 405, text: 'Reconnect', dashed: true },
];

test('shapes and arrows look like the design: 2px ink, 12px radius, open chevrons', async ({
  page,
}) => {
  await openBoard(page, 'shapes');
  await seed(page, designFlow);
  await expect.poll(async () => (await drawn(page, 'Rect')).length).toBe(3);

  const rects = await drawn(page, 'Rect');
  for (const rect of rects) {
    expect(rect).toMatchObject({ strokeWidth: 2, cornerRadius: 12, fill: '#FFFDF9' });
  }
  expect(rects.map((rect) => [rect.stroke, rect.dash])).toEqual([
    ['#2A2420', []],
    ['#2A2420', []],
    // The dashed "Reconnect" box is drawn in muted ink.
    ['#6B6158', [5, 4]],
  ]);
  const labels = await drawn(page, 'Text');
  expect(labels.map((label) => [label.text, label.fontSize, label.fontStyle, label.fill])).toEqual([
    ['Landing', 18, '500', '#2A2420'],
    ['Board', 18, '500', '#2A2420'],
    ['Reconnect', 18, '500', '#6B6158'],
  ]);

  // Each arrow is a shaft plus an open, unfilled three-point chevron, solid even when dashed.
  const lines = await drawn(page, 'Line');
  const heads = lines.filter((line) => line.points?.length === 6);
  expect(heads).toHaveLength(2);
  for (const head of heads) {
    expect(head).toMatchObject({ stroke: '#2A2420', strokeWidth: 2, dash: [] });
    expect(head.closed).toBeFalsy();
    expect(head.fill).toBeUndefined();
  }
  const shafts = lines.filter((line) => line.points?.length === 4);
  expect(shafts.map((shaft) => shaft.dash)).toEqual([[], [6, 5]]);

  // Open: just behind the tip, between the chevron's sides, the canvas is empty.
  const tip = { x: 510 + 126, y: 245 };
  expect((await objectPixel(page, tip.x - 11, tip.y + 4))[3]).toBe(0);
  expect((await objectPixel(page, tip.x - 1, tip.y))[3]).toBeGreaterThan(0);
});

test('a dragged arrow shows while dragging, before it is created', async ({ page }) => {
  await openBoard(page, 'shapes');
  await page.keyboard.press('a');
  const start = await onBoard(page, 200, 300);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x + 150, start.y, { steps: 6 });
  const draftLines = () =>
    page.evaluate(() => {
      const drafts = (window as unknown as KonvaWindow).Konva.stages[0]?.find('.drafts')[0];
      return drafts?.find('Line').length ?? 0;
    });
  await expect.poll(draftLines).toBe(2);
  expect(await objects(page)).toEqual([]);
  await page.mouse.up();
  await expect.poll(draftLines).toBe(0);
  await expect.poll(async () => (await objects(page)).length).toBe(1);
});

test('the board with a shape label open for editing has no axe violations', async ({ page }) => {
  await openBoard(page, 'shapes');
  await seed(page, [landing]);
  const at = await onBoard(page, 405, 238);
  await page.mouse.dblclick(at.x, at.y);
  await expect(labelEditor(page)).toBeFocused();
  const results = await new AxeBuilder({ page }).include('main').analyze();
  expect(results.violations).toEqual([]);
});

/**
 * Where the selection toolbar stands: whether it has more than four buttons, the ones
 * that aren't really under the pointer at their own centre, and the controls (the rail,
 * the zoom controls) any part of it sits under.
 */
async function toolbarLayout(page: Page) {
  const hits = await toolbar(page)
    .getByRole('button')
    .evaluateAll((buttons) =>
      buttons.map((button) => {
        const rect = button.getBoundingClientRect();
        const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
        return { name: button.getAttribute('aria-label'), hits: !!hit && button.contains(hit) };
      }),
    );
  const bar = await toolbar(page).boundingBox();
  const overlaps: string[] = [];
  for (const [name, control] of [
    ['rail', rail(page)],
    ['zoom', page.getByRole('group', { name: 'Zoom' })],
  ] as const) {
    const other = await control.boundingBox();
    const apart =
      !!bar &&
      !!other &&
      (bar.x >= other.x + other.width ||
        bar.x + bar.width <= other.x ||
        bar.y >= other.y + other.height ||
        bar.y + bar.height <= other.y);
    if (!apart) overlaps.push(name);
  }
  return {
    moreThanFourButtons: hits.length > 4,
    untappable: hits.filter((hit) => !hit.hits).map((hit) => hit.name),
    overlaps,
  };
}

/**
 * Every selection-toolbar button can be tapped, and the toolbar keeps clear of the rail
 * and the zoom controls. Polled: the toolbar can show before it has settled (#157).
 */
async function expectToolbarButtonsTappable(page: Page) {
  await expect(toolbar(page)).toBeVisible();
  await expect
    .poll(() => toolbarLayout(page))
    .toEqual({ moreThanFourButtons: true, untappable: [], overlaps: [] });
}

test.describe('at 390x844', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  // Near the top, middle and bottom of the rail's height (board y 96-676 at this size).
  for (const [where, y] of [
    ['top', 60],
    ['middle', 300],
    ['bottom', 600],
  ] as const) {
    test(`a shape by the ${where} of the rail gets a toolbar whose every button can be tapped (#83)`, async ({
      page,
    }) => {
      await openBoard(page, 'shapes');
      await page.keyboard.press('r');
      await drag(page, [100, y], [300, y + 40]);
      await expectToolbarButtonsTappable(page);
      await toolbarButton(page, 'Clay').click();
      await toolbarButton(page, 'Dashed').click();
      await expect.poll(() => only(page, 'rect')).toMatchObject({ color: 'clay', dashed: true });
    });

    test(`an arrow by the ${where} of the rail gets a toolbar whose every button can be tapped (#83)`, async ({
      page,
    }) => {
      await openBoard(page, 'shapes');
      await page.keyboard.press('a');
      await drag(page, [100, y + 40], [300, y + 40]);
      await expectToolbarButtonsTappable(page);
      await toolbarButton(page, 'Arrowhead').click();
      await expect.poll(() => only(page, 'arrow')).toMatchObject({ endArrowhead: false });
    });
  }

  test('a note near the rail keeps its toolbar clear of it too', async ({ page }) => {
    await openBoard(page, 'shapes');
    await seed(page, [
      {
        type: 'sticky',
        x: 100,
        y: 300,
        w: 200,
        h: 200,
        rotation: 0,
        text: '',
        color: 'butter',
        fontSize: 16,
      },
    ]);
    await click(page, 200, 400);
    await expectToolbarButtonsTappable(page);
  });
});
