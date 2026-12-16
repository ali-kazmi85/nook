import { expect, test, type Page } from '@playwright/test';
import {
  board,
  click,
  drag,
  expectMoveAndResize,
  note,
  objectById,
  objects,
  onBoard,
  openBoard,
  seed,
  selection,
} from './selectionBoard';

/** Selection, move, resize, rotate, multi-select, delete and duplicate (#13). */

interface TransformerView {
  nodes: number;
  borderStroke: string;
  anchorStroke: string;
  anchorFill: string;
}

/** What the selection's Konva Transformer is showing, read through `window.Konva`. */
const transformer = (page: Page) =>
  page.evaluate((): TransformerView | null => {
    interface KonvaTransformer {
      nodes(): unknown[];
      getAttr(name: string): string;
    }
    const konva = (
      window as unknown as {
        Konva: { stages: { find(selector: string): KonvaTransformer[] }[] };
      }
    ).Konva;
    const [found] = konva.stages[0]?.find('Transformer') ?? [];
    if (!found) return null;
    return {
      nodes: found.nodes().length,
      borderStroke: found.getAttr('borderStroke'),
      anchorStroke: found.getAttr('anchorStroke'),
      anchorFill: found.getAttr('anchorFill'),
    };
  });

/** Three notes in a row at x = 100, 400 and 700, y = 100, each 200 × 200. */
async function threeNotes(page: Page) {
  await openBoard(page);
  return seed(page, [note(100, 100), note(400, 100), note(700, 100)]);
}

test('click selects with clay handles, empty canvas deselects, shift toggles', async ({ page }) => {
  const [a, b, c] = await threeNotes(page);
  await click(page, 200, 200);
  expect(await selection(page)).toEqual([a]);
  expect(await transformer(page)).toEqual({
    nodes: 1,
    borderStroke: '#B0502C',
    anchorStroke: '#B0502C',
    anchorFill: '#FFFFFF',
  });

  await click(page, 500, 200, ['Shift']);
  await click(page, 800, 200, ['Shift']);
  expect(await selection(page)).toEqual([a, b, c]);
  expect(await transformer(page)).toMatchObject({ nodes: 3 });

  await click(page, 500, 200, ['Shift']);
  expect(await selection(page)).toEqual([a, c]);

  await click(page, 600, 500);
  expect(await selection(page)).toEqual([]);
  expect(await transformer(page)).toMatchObject({ nodes: 0 });
});

test('a marquee drag on empty canvas selects the objects it touches', async ({ page }) => {
  const [a, b] = await threeNotes(page);
  await drag(page, [50, 50], [450, 150]);
  expect(await selection(page)).toEqual([a, b]);
  // Shift adds another marquee to the selection.
  await page.keyboard.down('Shift');
  await drag(page, [750, 400], [780, 250]);
  await page.keyboard.up('Shift');
  expect((await selection(page)).length).toBe(3);
});

test('dragging a multi-selection moves it together, live for others before release', async ({
  page,
}) => {
  const [a, b, c] = await threeNotes(page);
  await click(page, 200, 200);
  await click(page, 500, 200, ['Shift']);

  const start = await onBoard(page, 200, 200);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x + 60, start.y + 120, { steps: 6 });
  // Still held: the throttled live write has reached the doc (what others receive).
  await expect.poll(async () => (await objectById(page, a ?? '')).y).toBe(220);
  await page.mouse.up();

  expect(await objectById(page, a ?? '')).toMatchObject({ x: 160, y: 220 });
  expect(await objectById(page, b ?? '')).toMatchObject({ x: 460, y: 220 });
  expect(await objectById(page, c ?? '')).toMatchObject({ x: 700, y: 100 });
  expect(await selection(page)).toEqual([a, b]);
});

test('a drag released outside the window keeps the move and ends the gesture', async ({ page }) => {
  const [a] = await threeNotes(page);
  const start = await onBoard(page, 200, 200);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x + 50, start.y + 50, { steps: 4 });
  await page.mouse.move(-40, -40, { steps: 4 });
  await page.mouse.up();
  const moved = await objectById(page, a ?? '');
  // A later plain move must not drag the note any further.
  const end = await onBoard(page, 900, 600);
  await page.mouse.move(end.x, end.y, { steps: 4 });
  expect(await objectById(page, a ?? '')).toEqual(moved);
  expect(moved.x).not.toBe(100);
});

test('the corner handle resizes the selected note', async ({ page }) => {
  await expectMoveAndResize(page);
});

test('the rotate handle turns the selected note around its centre', async ({ page }) => {
  await openBoard(page);
  const [id = ''] = await seed(page, [note(200, 150)]);
  await click(page, 300, 250);
  // The rotate handle sits 24px above the top edge's middle; drag it round to the right.
  await drag(page, [300, 126], [460, 250]);
  const turned = await objectById(page, id);
  expect(turned.rotation).toBeCloseTo(90, 0);
  // Turned around the centre: the top-left corner went to the top-right.
  expect(turned.x).toBeCloseTo(400, 0);
  expect(turned.y).toBeCloseTo(150, 0);
});

test('Delete and Backspace remove the selection', async ({ page }) => {
  const [, b, c] = await threeNotes(page);
  await click(page, 200, 200);
  await page.keyboard.press('Delete');
  expect((await objects(page)).map((o) => o.id)).toEqual([b, c]);
  expect(await selection(page)).toEqual([]);

  await click(page, 500, 200);
  await click(page, 800, 200, ['Shift']);
  await page.keyboard.press('Backspace');
  expect(await objects(page)).toEqual([]);
});

test('⌘D duplicates the selection, offset, and selects the copies', async ({ page }) => {
  const [a] = await threeNotes(page);
  await click(page, 200, 200);
  await page.keyboard.press('ControlOrMeta+d');
  const all = await objects(page);
  expect(all).toHaveLength(4);
  const copy = all.at(-1);
  expect(copy).toMatchObject({ type: 'sticky', x: 116, y: 116 });
  expect(copy?.id).not.toBe(a);
  expect(await selection(page)).toEqual([copy?.id]);
});

test('arrows nudge the selection (shift for 10px) and ⌘A selects everything', async ({ page }) => {
  const [a, b, c] = await threeNotes(page);
  await click(page, 200, 200);
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('Shift+ArrowDown');
  expect(await objectById(page, a ?? '')).toMatchObject({ x: 101, y: 109 });

  await page.keyboard.press('ControlOrMeta+a');
  expect(await selection(page)).toEqual([a, b, c]);
});

test('typing in a note never deletes or nudges the selection', async ({ page }) => {
  const [a] = await threeNotes(page);
  const at = await onBoard(page, 200, 200);
  await page.mouse.dblclick(at.x, at.y);
  const editor = page.getByRole('textbox', { name: 'Note text' });
  await expect(editor).toBeFocused();
  await page.keyboard.type('Hi');
  await page.keyboard.press('Backspace');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('Escape');
  await expect(board(page)).toBeFocused();
  expect(await objectById(page, a ?? '')).toMatchObject({ x: 100, y: 100, text: 'H' });
  expect(await objects(page)).toHaveLength(3);
});
