import { expect, test, type Page } from '@playwright/test';
import {
  board,
  click,
  drag,
  note,
  objects,
  onBoard,
  openBoard,
  seed,
  selection,
} from './selectionBoard';

/** The contextual toolbar over the selection (#14). */

const toolbar = (page: Page) => page.getByRole('toolbar', { name: 'Selection' });

const rect = (x: number, y: number) =>
  ({
    type: 'rect',
    x,
    y,
    w: 160,
    h: 100,
    rotation: 0,
    text: '',
    color: 'ink',
    dashed: false,
  }) as const;

/**
 * The toolbar's buttons by name, in order. Read it with `expect.poll`: the buttons can
 * render after the selection is reported, or after the toolbar shows (#157).
 */
const buttonNames = (page: Page) =>
  toolbar(page)
    .getByRole('button')
    .evaluateAll((buttons) => buttons.map((button) => button.getAttribute('aria-label')));

async function box(page: Page) {
  const found = await toolbar(page).boundingBox();
  if (!found) throw new Error('toolbar not visible');
  return found;
}

/**
 * The toolbar ends up above the board point (x, y), the top-left corner of the
 * selection, and aligned with its left edge. Polled: it can show before it is placed (#157).
 */
async function expectAbove(page: Page, x: number, y: number) {
  const corner = await onBoard(page, x, y);
  await expect
    .poll(async () => {
      const placed = await box(page);
      return {
        above: placed.y + placed.height < corner.y,
        alignedLeft: Math.abs(placed.x - corner.x) < 0.5,
      };
    })
    .toEqual({ above: true, alignedLeft: true });
}

test('shows sticky swatches, Aa, duplicate and delete above a selected note', async ({ page }) => {
  await openBoard(page);
  await seed(page, [note(200, 250)]);
  await expect(toolbar(page)).toBeHidden();

  await click(page, 300, 350);
  const bar = toolbar(page);
  await expect(bar).toBeVisible();
  await expect
    .poll(() => buttonNames(page))
    .toEqual(['Butter', 'Peach', 'Sage', 'Sky', 'Font size', 'Duplicate', 'Delete']);
  await expect(bar.getByRole('button', { name: 'Butter' })).toHaveAttribute('aria-pressed', 'true');
  await expect(bar.getByRole('button', { name: 'Peach' })).toHaveAttribute('aria-pressed', 'false');

  // Above the note, aligned with its left edge.
  await expectAbove(page, 200, 250);
  await expect(bar).toHaveAttribute('data-side', 'above');
});

test('a color applies to every selected note in one change', async ({ page }) => {
  await openBoard(page);
  const ids = await seed(page, [note(100, 250), note(400, 250, { color: 'sky' }), note(700, 250)]);
  await drag(page, [120, 200], [650, 300]);
  await expect.poll(() => selection(page)).toEqual(ids.slice(0, 2));

  // Mixed colors: no swatch is current.
  await expect(toolbar(page).locator('[aria-pressed="true"]')).toHaveCount(0);
  await toolbar(page).getByRole('button', { name: 'Peach' }).click();

  await expect
    .poll(async () => (await objects(page)).map((object) => object.color))
    .toEqual(['peach', 'peach', 'butter']);
  await expect(toolbar(page).getByRole('button', { name: 'Peach' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  // The selection survives clicks on the toolbar, its buttons and the gaps between them.
  expect(await selection(page)).toEqual(ids.slice(0, 2));
  const placed = await box(page);
  await page.mouse.click(placed.x + 3, placed.y + placed.height / 2);
  expect(await selection(page)).toEqual(ids.slice(0, 2));
});

test('Aa sets the font size of every selected note', async ({ page }) => {
  await openBoard(page);
  const ids = await seed(page, [note(100, 250), note(400, 250)]);
  await drag(page, [120, 200], [650, 300]);
  await expect.poll(() => selection(page)).toEqual(ids);

  const bar = toolbar(page);
  const aa = bar.getByRole('button', { name: 'Font size' });
  await expect(aa).toHaveAttribute('aria-expanded', 'false');
  await aa.click();
  await expect(aa).toHaveAttribute('aria-expanded', 'true');
  await expect(bar.getByRole('button', { name: 'Medium' })).toHaveAttribute('aria-pressed', 'true');
  await bar.getByRole('button', { name: 'Large' }).click();

  await expect
    .poll(async () =>
      (await objects(page)).map((object) => ('fontSize' in object ? object.fontSize : null)),
    )
    .toEqual([24, 24]);
  // Choosing closes the sizes and brings the swatches back.
  await expect(aa).toHaveAttribute('aria-expanded', 'false');
  await expect(bar.getByRole('button', { name: 'Butter' })).toBeVisible();

  // Escape closes the sizes without a change.
  // Opened with a click, focus stays on the board (#78).
  await aa.click();
  await page.keyboard.press('Escape');
  await expect(aa).toHaveAttribute('aria-expanded', 'false');
  await expect(board(page)).toBeFocused();
});

test('shapes get ink swatches and no Aa; a mixed selection gets neither', async ({ page }) => {
  await openBoard(page);
  const [shape, sticky] = await seed(page, [rect(100, 250), note(400, 250)]);
  await click(page, 180, 300);
  await expect.poll(() => selection(page)).toEqual([shape]);
  const names = () => buttonNames(page);
  await expect
    .poll(names)
    .toEqual(['Ink', 'Clay', 'Sage', 'Blue', 'Ellipse', 'Dashed', 'Duplicate', 'Delete']);
  await toolbar(page).getByRole('button', { name: 'Clay' }).click();
  await expect.poll(async () => (await objects(page))[0]?.color).toBe('clay');

  await click(page, 500, 350, ['Shift']);
  await expect.poll(() => selection(page)).toEqual([shape, sticky]);
  await expect.poll(names).toEqual(['Duplicate', 'Delete']);
});

test('duplicate selects the copies; delete removes the selection', async ({ page }) => {
  await openBoard(page);
  const [id] = await seed(page, [note(200, 250)]);
  await click(page, 300, 350);
  await toolbar(page).getByRole('button', { name: 'Duplicate' }).click();
  await expect.poll(async () => (await objects(page)).length).toBe(2);
  const copy = (await objects(page)).find((object) => object.id !== id);
  expect(copy).toMatchObject({ x: 216, y: 266 });
  expect(await selection(page)).toEqual([copy?.id]);

  await toolbar(page).getByRole('button', { name: 'Delete' }).click();
  await expect.poll(async () => (await objects(page)).map((object) => object.id)).toEqual([id]);
  expect(await selection(page)).toEqual([]);
  await expect(toolbar(page)).toBeHidden();
});

test('follows the selection through pan and zoom, and flips below near the top', async ({
  page,
}) => {
  await openBoard(page);
  await seed(page, [note(300, 300)]);
  await click(page, 400, 400);
  // Placed before the pans are measured from it.
  await expectAbove(page, 300, 300);
  const before = await box(page);

  // A plain wheel pans the canvas; the toolbar moves with the note.
  const centre = await onBoard(page, 600, 600);
  await page.mouse.move(centre.x, centre.y);
  await page.mouse.wheel(40, 120);
  await expect.poll(async () => (await box(page)).y).toBeCloseTo(before.y - 120, 0);
  expect((await box(page)).x).toBeCloseTo(before.x - 40, 0);

  // Panned so the note's top is near the canvas top: no room above, so it goes below.
  await page.mouse.wheel(0, 150);
  await expect(toolbar(page)).toHaveAttribute('data-side', 'below');
  const noteBottom = await onBoard(page, 0, 300 + 200 - 270);
  expect((await box(page)).y).toBeGreaterThan(noteBottom.y);

  // Zooming out pulls the note away from the top again.
  await page.keyboard.down('Control');
  await page.mouse.wheel(0, 100);
  await page.keyboard.up('Control');
  await expect(toolbar(page)).toHaveAttribute('data-side', 'above');
});

test('arrow keys move focus along the toolbar without nudging the selection', async ({ page }) => {
  await openBoard(page);
  const [id] = await seed(page, [note(200, 250)]);
  await click(page, 300, 350);
  const bar = toolbar(page);
  await bar.getByRole('button', { name: 'Butter' }).focus();
  await page.keyboard.press('ArrowRight');
  await expect(bar.getByRole('button', { name: 'Peach' })).toBeFocused();
  expect((await objects(page))[0]).toMatchObject({ id, x: 200, y: 250 });
  await page.keyboard.press('End');
  await expect(bar.getByRole('button', { name: 'Delete' })).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect(bar.getByRole('button', { name: 'Duplicate' })).toBeFocused();
  expect((await objects(page))[0]).toMatchObject({ id, x: 200, y: 250 });
  // One tab stop: Tab leaves the toolbar from the focused item.
  await expect(bar.locator('[tabindex="0"]')).toHaveCount(1);
});

test('is hidden while dragging the selection', async ({ page }) => {
  await openBoard(page);
  await seed(page, [note(200, 250)]);
  await click(page, 300, 350);
  await expect(toolbar(page)).toBeVisible();
  const start = await onBoard(page, 300, 350);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x + 60, start.y + 40, { steps: 4 });
  await expect(toolbar(page)).toBeHidden();
  await page.mouse.up();
  await expect(toolbar(page)).toBeVisible();
  await expect(board(page)).toBeVisible();
});

test('arrow keys still walk the toolbar after the sizes open and close', async ({ page }) => {
  await openBoard(page);
  await seed(page, [note(200, 250)]);
  await click(page, 300, 350);
  const bar = toolbar(page);
  const aa = bar.getByRole('button', { name: 'Font size' });
  const focused = (name: string) => expect(bar.getByRole('button', { name })).toBeFocused();
  const tabStop = () =>
    bar.locator('[tabindex="0"]').evaluateAll((items) => items.map((item) => item.ariaLabel));

  await aa.focus();
  await page.keyboard.press('Enter');
  await expect(aa).toHaveAttribute('aria-expanded', 'true');
  await expect(aa).toBeFocused();
  await expect.poll(tabStop).toEqual(['Font size']);
  await page.keyboard.press('ArrowLeft');
  await focused('Large');
  await page.keyboard.press('ArrowRight');
  await focused('Font size');
  await page.keyboard.press('ArrowRight');
  await focused('Duplicate');

  // Escape closes the sizes; focus and the tab stop stay on Aa.
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('Escape');
  await expect(aa).toHaveAttribute('aria-expanded', 'false');
  await expect.poll(tabStop).toEqual(['Font size']);
  await page.keyboard.press('ArrowLeft');
  await focused('Sky');

  // Choosing a size closes them the same way.
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Enter');
  await page.keyboard.press('ArrowLeft');
  await focused('Large');
  await page.keyboard.press('Enter');
  await expect(aa).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await focused('Duplicate');
});

test('keyboard duplicate keeps focus in the toolbar; delete hands it to the board', async ({
  page,
}) => {
  await openBoard(page);
  const [id] = await seed(page, [note(200, 250)]);
  await click(page, 300, 350);
  const bar = toolbar(page);
  await bar.getByRole('button', { name: 'Duplicate' }).focus();
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await objects(page)).length).toBe(2);
  expect(await selection(page)).not.toEqual([id]);
  await expect(bar.getByRole('button', { name: 'Duplicate' })).toBeFocused();

  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await objects(page)).map((object) => object.id)).toEqual([id]);
  await expect(board(page)).toBeFocused();
});
