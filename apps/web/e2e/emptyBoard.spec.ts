import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { board, card, emptyState, objects, openBoard, railButton, seed } from './emptyBoardPage';

/** The empty board (#18, 04-board-empty.png): shown while the board has no objects. */

const note = {
  type: 'sticky',
  x: 100,
  y: 100,
  w: 200,
  h: 200,
  rotation: 0,
  text: 'hello',
  color: 'butter',
  fontSize: 18,
} as const;

test('an empty board shows the heading, quick actions and the invite card', async ({ page }) => {
  await openBoard(page);

  const region = emptyState(page);
  await expect(region).toBeVisible();
  const heading = region.getByRole('heading', { name: 'A fresh nook.' });
  await expect(heading).toHaveCSS('font-family', /Fraunces/);
  await expect(region).toContainText(
    'Pick a tool to start, or double-click anywhere to drop a sticky note. Everything saves as you go.',
  );
  for (const [name, key] of [
    ['Sticky note', 'S'],
    ['Draw', 'P'],
    ['Shape', 'R'],
  ] as const) {
    await expect(card(page, name)).toHaveAttribute('aria-keyshortcuts', key);
    await expect(card(page, name).locator('kbd')).toHaveText(key);
  }
  await expect(region).toContainText(
    'Bring people in: share the link, or tell them to type design-sync on Nook.',
  );
  await expect(region.getByRole('button', { name: 'Copy link' })).toBeVisible();
});

for (const [name, tool] of [
  ['Sticky note', 'Sticky note'],
  ['Draw', 'Pen'],
  ['Shape', 'Rectangle'],
] as const) {
  test(`the ${name} card activates the ${tool} tool`, async ({ page }) => {
    await openBoard(page);
    await expect(railButton(page, 'Select')).toHaveAttribute('aria-pressed', 'true');

    await card(page, name).click();

    await expect(railButton(page, tool)).toHaveAttribute('aria-pressed', 'true');
    await expect(railButton(page, 'Select')).toHaveAttribute('aria-pressed', 'false');
    expect(await objects(page)).toEqual([]);
  });
}

test('it hides once a note is placed, and comes back when the board is empty again', async ({
  page,
}) => {
  await openBoard(page);
  await card(page, 'Sticky note').click();
  const area = await board(page).boundingBox();
  if (!area) throw new Error('board not visible');
  await page.mouse.click(area.x + 200, area.y + 120);

  await expect(emptyState(page)).toHaveCount(0);
  expect(await objects(page)).toHaveLength(1);

  await page.keyboard.press('Escape');
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(() => objects(page)).toEqual([]);
  await expect(emptyState(page)).toBeVisible();
});

test('it hides while a stroke is being drawn, and stays hidden once it lands', async ({ page }) => {
  await openBoard(page);
  await card(page, 'Draw').click();
  const heading = await emptyState(page).getByRole('heading').boundingBox();
  if (!heading) throw new Error('heading not visible');

  // The stroke starts on the heading: everything but the buttons reaches the tool.
  await page.mouse.move(heading.x + 20, heading.y + heading.height / 2);
  await page.mouse.down();
  await page.mouse.move(heading.x + 120, heading.y + 40, { steps: 5 });
  await expect(emptyState(page)).toHaveCount(0);
  await page.mouse.up();

  await expect.poll(async () => (await objects(page)).map((o) => o.type)).toEqual(['stroke']);
  await expect(emptyState(page)).toHaveCount(0);
});

test('it hides while a shape is being dragged out', async ({ page }) => {
  await openBoard(page);
  await card(page, 'Shape').click();
  const heading = await emptyState(page).getByRole('heading').boundingBox();
  if (!heading) throw new Error('heading not visible');

  await page.mouse.move(heading.x + 20, heading.y + heading.height / 2);
  await page.mouse.down();
  await page.mouse.move(heading.x + 160, heading.y + 120, { steps: 5 });
  await expect(emptyState(page)).toHaveCount(0);
  await page.mouse.up();

  await expect.poll(async () => (await objects(page)).map((o) => o.type)).toEqual(['rect']);
});

test('a double-click on the empty state drops a sticky note there', async ({ page }) => {
  await openBoard(page);
  await emptyState(page).getByRole('heading').dblclick();

  await expect.poll(async () => (await objects(page)).map((o) => o.type)).toEqual(['sticky']);
  await expect(page.getByRole('textbox', { name: 'Note text' })).toBeFocused();
  await expect(emptyState(page)).toHaveCount(0);
});

test('it hides when an object arrives in the doc from elsewhere', async ({ page }) => {
  await openBoard(page);
  await expect(emptyState(page)).toBeVisible();

  await seed(page, [note]);

  await expect(emptyState(page)).toHaveCount(0);
});

test('its Copy link puts the board URL on the clipboard', async ({ page, context, baseURL }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await openBoard(page);

  await emptyState(page).getByRole('button', { name: 'Copy link' }).click();

  await expect(page.getByRole('region', { name: 'Notifications' })).toContainText('Link copied');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
    `${baseURL}/b/design-sync`,
  );
});

async function box(locator: Locator) {
  const result = await locator.boundingBox();
  if (!result) throw new Error('not visible');
  return result;
}

type Box = Awaited<ReturnType<typeof box>>;
const overlaps = (a: Box, b: Box) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
const inside = (inner: Box, outer: Box) =>
  inner.x >= outer.x &&
  inner.y >= outer.y &&
  inner.x + inner.width <= outer.x + outer.width &&
  inner.y + inner.height <= outer.y + outer.height;

async function expectLaidOut(page: Page) {
  const region = emptyState(page);
  const parts = [
    region.getByRole('heading'),
    card(page, 'Sticky note'),
    card(page, 'Draw'),
    card(page, 'Shape'),
    region.getByRole('button', { name: 'Copy link' }),
  ];
  const area = await box(board(page));
  const obstacles = await Promise.all([
    box(page.getByRole('toolbar', { name: 'Tools' })),
    box(page.getByRole('group', { name: 'Zoom' })),
  ]);
  for (const part of parts) {
    await expect(part).toBeVisible();
    const partBox = await box(part);
    expect(inside(partBox, area)).toBe(true);
    for (const obstacle of obstacles) expect(overlaps(partBox, obstacle)).toBe(false);
  }
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBe(0);
}

for (const viewport of [
  { width: 1440, height: 900 },
  { width: 1024, height: 768 },
  { width: 1280, height: 720 },
  { width: 390, height: 844 },
]) {
  test(`fits ${viewport.width}×${viewport.height} clear of the rail and zoom card`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await openBoard(page);
    await expectLaidOut(page);
  });
}

test('has no detectable accessibility violations', async ({ page }) => {
  await openBoard(page);
  await expect(emptyState(page)).toBeVisible();
  const results = await new AxeBuilder({ page }).analyze();
  expect(results.violations.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
});
