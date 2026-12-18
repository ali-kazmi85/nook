import { coreColors, noteColors, participantColors, type NewBoardObject } from '@nook/shared';
import { expect, test } from '@playwright/test';
import { writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { Awareness, encodeAwarenessUpdate } from 'y-protocols/awareness';
import * as Y from 'yjs';
import {
  cspViolations,
  exportAs,
  exportButton,
  exportItem,
  exportMenu,
  parseSvg,
  pngDimensions,
  readPng,
  todaysName,
  transparentToggle,
  watchCsp,
} from './exportBoard';
import { receivePresence } from './penBoard';
import { editingTag, remoteOutlines } from './presenceBoard';
import { click, objects, openBoard, seed } from './selectionBoard';

/** Export PNG and SVG (#25, PRD 4.6). Every page here runs under the SPA's CSP. */

const PAPER = coreColors.paper;
const SURFACE = coreColors.surface;

const rect = (x: number, y: number, w: number, h: number, extra: object = {}): NewBoardObject =>
  ({
    type: 'rect',
    x,
    y,
    w,
    h,
    rotation: 0,
    text: '',
    color: 'ink',
    dashed: false,
    ...extra,
  }) as NewBoardObject;

const note = (x: number, y: number, extra: object = {}): NewBoardObject =>
  ({
    type: 'sticky',
    x,
    y,
    w: 200,
    h: 200,
    rotation: 0,
    text: '',
    color: 'butter',
    fontSize: 16,
    ...extra,
  }) as NewBoardObject;

test.beforeEach(async ({ page }) => {
  await watchCsp(page);
});

test.afterEach(async ({ page }) => {
  expect(await cspViolations(page)).toEqual([]);
});

test('the Export menu offers the whole board as PNG or SVG, by pointer and keyboard', async ({
  page,
}) => {
  await openBoard(page, 'export-menu');
  const downloads: string[] = [];
  page.on('download', (download) => downloads.push(download.suggestedFilename()));
  await expect(exportButton(page)).toBeEnabled();
  await expect(exportButton(page)).toHaveAttribute('aria-haspopup', 'menu');

  // An empty board has nothing to export: both formats are disabled, and say why.
  await exportButton(page).click();
  await expect(exportButton(page)).toHaveAttribute('aria-expanded', 'true');
  await expect(exportItem(page, 'PNG')).toHaveAttribute('aria-disabled', 'true');
  await expect(exportItem(page, 'SVG')).toHaveAttribute('aria-disabled', 'true');
  await expect(exportMenu(page)).toHaveAccessibleDescription(
    'Nothing to export yet: the board is empty.',
  );
  // Playwright won't click a disabled item by itself; a person still can.
  await exportItem(page, 'PNG').click({ force: true });
  await expect(exportMenu(page)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(exportMenu(page)).toHaveCount(0);
  // Opened with a click, the menu hands focus back to where it was, here the page (#78).
  await expect(exportButton(page)).not.toBeFocused();
  expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true);

  await seed(page, [rect(100, 100, 200, 100)]);
  await exportButton(page).focus();
  await page.keyboard.press('ArrowDown');
  await expect(exportItem(page, 'PNG')).toBeFocused();
  await expect(exportItem(page, 'PNG')).not.toHaveAttribute('aria-disabled');
  await expect(exportMenu(page)).not.toHaveAccessibleDescription(/Nothing/);
  await page.keyboard.press('ArrowDown');
  await expect(exportItem(page, 'SVG')).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(transparentToggle(page)).toBeFocused();
  await expect(transparentToggle(page)).toHaveAttribute('aria-checked', 'false');
  await page.keyboard.press('Space');
  await expect(transparentToggle(page)).toHaveAttribute('aria-checked', 'true');
  await page.keyboard.press('ArrowDown');
  await expect(exportItem(page, 'PNG')).toBeFocused();

  // A press outside closes it; nothing was downloaded along the way.
  await click(page, 700, 500);
  await expect(exportMenu(page)).toHaveCount(0);
  expect(downloads).toEqual([]);
});

test('while an export runs, the button says so and starts no second one', async ({ page }) => {
  await openBoard(page, 'export-busy');
  await seed(page, [rect(100, 100, 200, 100)]);
  // Hold the export code back, so the export stays in progress until released.
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route('**/assets/exportBoard-*.js', async (route) => {
    await held;
    await route.continue();
  });
  const downloads: string[] = [];
  page.on('download', (download) => downloads.push(download.suggestedFilename()));

  await exportButton(page).click();
  await exportItem(page, 'PNG').click();
  await expect(exportButton(page)).toHaveText('Exporting…');
  await expect(exportButton(page)).toHaveAttribute('aria-busy', 'true');
  await expect(exportButton(page)).toHaveAttribute('aria-disabled', 'true');
  // A second go can't even open the menu until the first is done.
  await exportButton(page).click({ force: true });
  await expect(exportMenu(page)).toHaveCount(0);
  await exportButton(page).press('ArrowDown');
  await expect(exportMenu(page)).toHaveCount(0);

  const download = page.waitForEvent('download');
  release();
  await download;
  await expect(exportButton(page)).toHaveText('Export');
  await expect(exportButton(page)).not.toHaveAttribute('aria-busy');
  expect(downloads).toEqual([await todaysName(page, 'export-busy', 'png')]);
});

test('PNG: the content bounds plus 32 px of paper, at 2×, named after the board and today', async ({
  page,
}) => {
  await openBoard(page, 'export-png');
  // Content bounds 100..500 × 50..400, so the frame is 68..532 × 18..432.
  await seed(page, [rect(100, 50, 200, 100), rect(400, 300, 100, 100, { color: 'clay' })]);

  const png = await exportAs(page, 'PNG');
  expect(png.name).toBe(await todaysName(page, 'export-png', 'png'));
  expect(pngDimensions(png.data)).toEqual({ width: (400 + 64) * 2, height: (350 + 64) * 2 });
  const px = (x: number, y: number): [number, number] => [(x - 68) * 2, (y - 18) * 2];
  const { points } = await readPng(page, png.data, [
    [1, 1],
    px(200, 100),
    px(400, 350),
    px(450, 350),
  ]);
  expect(points).toEqual([PAPER, SURFACE, coreColors.clay, SURFACE]);
});

test('PNG: every object, at negative coordinates and off-screen, wherever the view is', async ({
  page,
}) => {
  await openBoard(page, 'export-everything');
  await seed(page, [note(-700, -500, { color: 'sky' }), note(1400, 900)]);
  await page.getByRole('button', { name: 'Zoom in' }).click();
  await page.getByRole('button', { name: 'Zoom in' }).click();

  // Bounds -700..1600 × -500..1100; the frame starts at (-732, -532).
  const png = await exportAs(page, 'PNG');
  expect(pngDimensions(png.data)).toEqual({ width: (2300 + 64) * 2, height: (1600 + 64) * 2 });
  const px = (x: number, y: number): [number, number] => [(x + 732) * 2, (y + 532) * 2];
  const { points } = await readPng(page, png.data, [px(-600, -400), px(1500, 1000), [1, 1]]);
  expect(points).toEqual([noteColors.sky, noteColors.butter, PAPER]);
});

test('PNG: a board wider than 8k pixels at 2× is scaled down evenly to 8192 px', async ({
  page,
}) => {
  await openBoard(page, 'export-cap');
  await seed(page, [rect(0, 0, 10_000, 2000)]);

  // The frame is 10064 × 2064 units: 2× would be 20128 px wide.
  const png = await exportAs(page, 'PNG');
  const scale = 8192 / 10_064;
  expect(pngDimensions(png.data)).toEqual({ width: 8192, height: Math.floor(2064 * scale) });
  const px = (x: number, y: number): [number, number] => [
    Math.round((x + 32) * scale),
    Math.round((y + 32) * scale),
  ];
  const { points } = await readPng(page, png.data, [px(100, 1000), px(9900, 1000), [8190, 5]]);
  expect(points).toEqual([SURFACE, SURFACE, PAPER]);
});

test('PNG: a large, squarish board is scaled down evenly to 16 megapixels (iOS’s canvas limit)', async ({
  page,
}) => {
  await openBoard(page, 'export-area-cap');
  await seed(page, [rect(0, 0, 3500, 2500)]);

  // The frame is 3564 × 2564 units: 2× would be 36.6 megapixels.
  const png = await exportAs(page, 'PNG');
  const scale = Math.sqrt(16_000_000 / (3564 * 2564));
  const size = pngDimensions(png.data);
  expect(size).toEqual({ width: Math.floor(3564 * scale), height: Math.floor(2564 * scale) });
  expect(size.width * size.height).toBeLessThanOrEqual(16_000_000);
  const px = (x: number, y: number): [number, number] => [
    Math.round((x + 32) * scale),
    Math.round((y + 32) * scale),
  ];
  const { points } = await readPng(page, png.data, [px(100, 100), px(3400, 2400), [3, 3]]);
  expect(points).toEqual([SURFACE, SURFACE, PAPER]);
});

test('PNG: no board UI (selection, others’ cursors and outlines, the grid), or no paper', async ({
  page,
}) => {
  await openBoard(page, 'export-no-ui');
  const [id] = await seed(page, [rect(300, 200, 200, 100)]);
  await click(page, 400, 250);
  await expect.poll(async () => (await objects(page)).length).toBe(1);
  const omar = new Awareness(new Y.Doc());
  try {
    omar.setLocalState({
      participantId: 'e2e-omar',
      name: 'Omar',
      color: participantColors[2],
      cursor: { x: 280, y: 180 },
      selection: [id],
      editing: id,
    });
    await receivePresence(page, encodeAwarenessUpdate(omar, [omar.clientID]));
    await expect.poll(() => remoteOutlines(page)).toHaveLength(1);
    await expect(editingTag(page, 'Omar')).toBeVisible();
    await expect(page.locator('[data-remote-cursor="Omar"]')).toBeVisible();

    // The frame is 268..532 × 168..332 (528 × 328 px). Everything more than 3 units
    // outside the rectangle, where handles, outlines and the cursor would be, is paper.
    const bands: [number, number, number, number][] = [
      [0, 0, 528, 58],
      [0, 270, 528, 58],
      [0, 0, 58, 328],
      [470, 0, 58, 328],
    ];
    const png = await exportAs(page, 'PNG');
    expect(pngDimensions(png.data)).toEqual({ width: 528, height: 328 });
    const opaque = await readPng(page, png.data, [[264, 164]], bands);
    expect(opaque.points).toEqual([SURFACE]);
    expect(opaque.regions).toEqual(bands.map(() => [PAPER]));

    await exportButton(page).click();
    await transparentToggle(page).click();
    const clear = await exportAs(page, 'PNG');
    const transparent = await readPng(page, clear.data, [[264, 164]], bands);
    expect(transparent.points).toEqual([SURFACE]);
    expect(transparent.regions).toEqual(bands.map(() => ['transparent']));
  } finally {
    omar.destroy();
  }
});

const TRICKY = 'Ship it <script>alert(1)</script> & ]]> "now"';

test('SVG: valid XML from the doc, one group per object with real text, standalone in Inter', async ({
  page,
  context,
}, testInfo) => {
  await openBoard(page, 'export-svg');
  await seed(page, [
    note(0, 0, { w: 420, text: TRICKY, rotation: 2 }),
    {
      type: 'text',
      x: 0,
      y: -80,
      w: 400,
      h: 44,
      rotation: 0,
      text: 'Onboarding flow, v2',
      color: 'ink',
      fontSize: 34,
    },
    rect(500, 0, 210, 76, { text: 'Landing' }),
    {
      type: 'ellipse',
      x: 800,
      y: 0,
      w: 210,
      h: 76,
      rotation: -10,
      text: 'Board',
      color: 'clay',
      dashed: true,
    },
    {
      type: 'line',
      x: 500,
      y: 200,
      rotation: 0,
      points: [0, 0, 120, 40],
      color: 'sage',
      dashed: false,
    },
    {
      type: 'arrow',
      x: 710,
      y: 38,
      rotation: 0,
      points: [0, 0, 90, 0],
      color: 'ink',
      dashed: false,
      startArrowhead: false,
      endArrowhead: true,
    },
    {
      type: 'stroke',
      x: 820,
      y: 150,
      rotation: 0,
      points: [0, 0, 30, 20, 60, 0],
      color: 'clay',
      width: 4,
    },
  ]);
  const board = await objects(page);
  const byType: Record<string, number> = {};
  for (const object of board) byType[object.type] = (byType[object.type] ?? 0) + 1;

  const file = await exportAs(page, 'SVG');
  expect(file.name).toBe(await todaysName(page, 'export-svg', 'svg'));
  const svg = await parseSvg(page, file.data.toString('utf8'));
  expect(svg.error).toBeNull();
  expect(svg.root).toBe('svg');
  expect(svg.types).toEqual(byType);
  // A rect for the note and the rectangle; paths for the line, the arrow's shaft and
  // head, and the stroke; text for the note, the text box and both labels.
  expect(svg.tags).toMatchObject({ rect: 2, ellipse: 1, path: 4, text: 4 });
  expect(svg.texts.map((text) => text.replace(/\s+/g, ' '))).toEqual([
    TRICKY,
    'Onboarding flow, v2',
    'Landing',
    'Board',
  ]);
  expect(svg.scripts).toBe(0);
  expect(svg.fontFace).toBe(true);

  // Opened on its own, the file shows its text in the embedded Inter.
  const path = testInfo.outputPath('board.svg');
  await writeFile(path, file.data);
  const standalone = await context.newPage();
  await standalone.goto(pathToFileURL(path).href);
  const fonts = await standalone.evaluate(async () => {
    await document.fonts.ready;
    return {
      loaded: [...document.fonts]
        .filter((font) => font.status === 'loaded')
        .map((font) => font.family.replace(/["']/g, '')),
      check: document.fonts.check("500 18px 'Inter Variable'", 'Landing'),
      texts: [...document.querySelectorAll('text')].map((el) => getComputedStyle(el).fontFamily),
    };
  });
  expect(fonts.loaded).toContain('Inter Variable');
  expect(fonts.check).toBe(true);
  expect(fonts.texts.every((family) => family.startsWith('"Inter Variable"'))).toBe(true);
  await standalone.close();
});
