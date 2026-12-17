import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { stubGateway } from './syncStub';

/** The tool rail (#11): tools, their shortcuts and the active-tool state. */

interface Camera {
  x: number;
  y: number;
  zoom: number;
}

type HookedWindow = Window & { __nookTest: { camera(): Camera } };

const TOOLS = [
  ['Select', 'V'],
  ['Hand', 'H'],
  ['Pen', 'P'],
  ['Eraser', 'E'],
  ['Text', 'T'],
  ['Sticky note', 'S'],
  ['Rectangle', 'R'],
  ['Arrow', 'A'],
] as const;

const rail = (page: Page) => page.getByRole('toolbar', { name: 'Tools' });
const toolButton = (page: Page, name: string) =>
  rail(page).getByRole('button', { name, exact: true });
const board = (page: Page) => page.getByRole('main', { name: 'Board' });
/** The canvas element, which carries the active tool's cursor. */
const canvasCursor = (page: Page) =>
  board(page)
    .locator('div:has(> .konvajs-content)')
    .evaluate((element) => getComputedStyle(element).cursor);
const camera = (page: Page) =>
  page.evaluate(() => (window as unknown as HookedWindow).__nookTest.camera());

async function openBoard(page: Page, { joined = true } = {}) {
  await stubGateway(page);
  await page.route('**/api/boards/*', (route) =>
    route.fulfill({ json: { slug: 'tools', displayName: 'Tools' } }),
  );
  if (joined) {
    await page.addInitScript(() => sessionStorage.setItem('nook:display-name', 'Ali'));
  }
  await page.goto('/b/tools');
}

/** Resolves `var(--name)` to the computed colour the browser would paint. */
function tokenColor(page: Page, token: string) {
  return page.evaluate((name) => {
    const probe = document.createElement('div');
    probe.style.color = `var(${name})`;
    document.body.append(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  }, token);
}

test('the rail lists the tools in design order, then undo and redo', async ({ page }) => {
  await openBoard(page);
  const buttons = rail(page).getByRole('button');
  await expect(buttons).toHaveCount(TOOLS.length + 2);
  for (const [index, [name, key]] of TOOLS.entries()) {
    await expect(buttons.nth(index)).toHaveAccessibleName(name);
    await expect(buttons.nth(index)).toHaveAttribute('aria-keyshortcuts', key);
  }
  await expect(buttons.nth(TOOLS.length)).toHaveAccessibleName('Undo');
  await expect(buttons.nth(TOOLS.length + 1)).toHaveAccessibleName('Redo');
  await expect(toolButton(page, 'Undo')).toHaveAttribute('aria-disabled', 'true');
  await expect(toolButton(page, 'Redo')).toHaveAttribute('aria-disabled', 'true');
  await expect(rail(page)).toHaveAttribute('aria-orientation', 'vertical');
});

test('the rail appears only once the visitor has joined', async ({ page }) => {
  await openBoard(page, { joined: false });
  await expect(page.getByRole('dialog', { name: /You’re joining/ })).toBeVisible();
  await expect(rail(page)).toHaveCount(0);
});

test('clicking a tool activates it with a clay background and its cursor', async ({ page }) => {
  await openBoard(page);
  const clay = await tokenColor(page, '--clay');
  const white = await tokenColor(page, '--on-accent');

  await expect(toolButton(page, 'Select')).toHaveAttribute('aria-pressed', 'true');
  await expect(toolButton(page, 'Select')).toHaveCSS('background-color', clay);
  expect(await canvasCursor(page)).toBe('default');

  await toolButton(page, 'Pen').click();
  await expect(toolButton(page, 'Pen')).toHaveAttribute('aria-pressed', 'true');
  await expect(toolButton(page, 'Select')).toHaveAttribute('aria-pressed', 'false');
  await expect(toolButton(page, 'Pen')).toHaveCSS('background-color', clay);
  await expect(toolButton(page, 'Pen')).toHaveCSS('color', white);
  await expect(toolButton(page, 'Select')).not.toHaveCSS('background-color', clay);
  expect(await canvasCursor(page)).toBe('crosshair');

  await toolButton(page, 'Text').click();
  expect(await canvasCursor(page)).toBe('text');
});

test('each shortcut activates its tool', async ({ page }) => {
  await openBoard(page);
  await expect(rail(page)).toBeVisible();
  await board(page).focus();
  for (const [name, key] of [...TOOLS.slice(1), TOOLS[0]]) {
    await page.keyboard.press(key.toLowerCase());
    await expect(toolButton(page, name)).toHaveAttribute('aria-pressed', 'true');
    await expect(rail(page).locator('[aria-pressed="true"]')).toHaveCount(1);
  }
});

test('the hand tool pans with a primary drag and shows a grab cursor', async ({ page }) => {
  await openBoard(page);
  await board(page).focus();
  await page.keyboard.press('h');
  await expect(toolButton(page, 'Hand')).toHaveAttribute('aria-pressed', 'true');
  expect(await canvasCursor(page)).toBe('grab');

  const box = await board(page).boundingBox();
  if (!box) throw new Error('board not visible');
  // Above the empty board's buttons (#18), which keep their presses.
  await page.mouse.move(box.x + 400, box.y + 150);
  await page.mouse.down();
  await page.mouse.move(box.x + 460, box.y + 190);
  await page.mouse.up();
  await expect.poll(() => camera(page)).toEqual({ x: 60, y: 40, zoom: 1 });

  // Back on select, a primary drag no longer pans.
  await page.keyboard.press('v');
  await page.mouse.down();
  await page.mouse.move(box.x + 300, box.y + 100);
  await page.mouse.up();
  await expect.poll(() => camera(page)).toEqual({ x: 60, y: 40, zoom: 1 });
});

test('shortcuts are ignored while typing and with modifier keys', async ({ page }) => {
  await openBoard(page);
  await expect(rail(page)).toBeVisible();
  await page.evaluate(() => {
    const input = document.createElement('input');
    input.setAttribute('aria-label', 'Scratch');
    const editor = document.createElement('div');
    editor.contentEditable = 'true';
    editor.setAttribute('aria-label', 'Editor');
    document.body.append(input, editor);
  });

  await page.getByRole('textbox', { name: 'Scratch' }).fill('hp');
  await expect(page.getByRole('textbox', { name: 'Scratch' })).toHaveValue('hp');
  await page.getByLabel('Editor').click();
  await page.keyboard.type('erase');
  await expect(page.getByLabel('Editor')).toHaveText('erase');
  await expect(toolButton(page, 'Select')).toHaveAttribute('aria-pressed', 'true');

  await board(page).focus();
  await page.keyboard.press('Shift+H');
  await page.keyboard.press('Alt+P');
  await expect(toolButton(page, 'Select')).toHaveAttribute('aria-pressed', 'true');
});

test('the rail is one tab stop with arrow-key navigation and shortcut tooltips', async ({
  page,
}) => {
  await openBoard(page);
  await toolButton(page, 'Eraser').click();
  await board(page).focus();
  await page.keyboard.press('v');

  // The roving tab stop stays on the last focused item.
  await toolButton(page, 'Eraser').focus();
  await page.keyboard.press('ArrowDown');
  await expect(toolButton(page, 'Text')).toBeFocused();
  await expect(toolButton(page, 'Text')).toHaveAttribute('tabindex', '0');
  await expect(toolButton(page, 'Eraser')).toHaveAttribute('tabindex', '-1');

  const tooltip = toolButton(page, 'Text').locator('[aria-hidden="true"]').last();
  await expect(tooltip).toHaveText('Text T');
  await expect(tooltip).toHaveCSS('opacity', '1');

  await page.keyboard.press('Enter');
  await expect(toolButton(page, 'Text')).toHaveAttribute('aria-pressed', 'true');

  await page.keyboard.press('End');
  await expect(toolButton(page, 'Redo')).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(toolButton(page, 'Select')).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await expect(toolButton(page, 'Redo')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(toolButton(page, 'Text')).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('Home');
  await expect(toolButton(page, 'Select')).toBeFocused();
  await expect(toolButton(page, 'Select')).toHaveCSS('outline-style', 'solid');

  // Tab leaves the toolbar in one step.
  const tabStops = await rail(page).locator('button[tabindex="0"]').count();
  expect(tabStops).toBe(1);
});

test('the board with the rail has no axe violations', async ({ page }) => {
  await openBoard(page);
  await expect(rail(page)).toBeVisible();
  const results = await new AxeBuilder({ page }).analyze();
  expect(results.violations.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
});

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

async function boxOf(locator: ReturnType<Page['locator']>): Promise<Box> {
  const box = await locator.boundingBox();
  if (!box) throw new Error('not visible');
  return box;
}

const inside = (inner: Box, outer: Box) =>
  inner.x >= outer.x - 0.5 &&
  inner.y >= outer.y - 0.5 &&
  inner.x + inner.width <= outer.x + outer.width + 0.5 &&
  inner.y + inner.height <= outer.y + outer.height + 0.5;

const overlaps = (a: Box, b: Box) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

interface RailViewport {
  width: number;
  height: number;
  /** The rail must fit without its scroll fallback. */
  fits?: boolean;
  /** The rail must be vertically centred in the board area. */
  centred?: boolean;
}

const VIEWPORTS: RailViewport[] = [
  { width: 1440, height: 900, fits: true, centred: true },
  { width: 1366, height: 657, fits: true, centred: true },
  { width: 1280, height: 600, fits: true },
  // The tallest viewport on the most compact sizing: only ~2px of slack.
  { width: 1280, height: 521, fits: true },
  { width: 375, height: 560, fits: true },
  { width: 800, height: 480 },
];

for (const { width, height, fits, centred } of VIEWPORTS) {
  test(`the rail fits the board area at ${width}x${height}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await openBoard(page);
    await expect(rail(page)).toBeVisible();

    const railBox = await boxOf(rail(page));
    const mainBox = await boxOf(board(page));
    const topBar = await boxOf(page.getByRole('banner'));
    const zoomCard = await boxOf(page.getByRole('group', { name: 'Zoom' }));
    expect(inside(railBox, mainBox)).toBe(true);
    expect(railBox.y).toBeGreaterThanOrEqual(topBar.y + topBar.height);
    expect(overlaps(railBox, zoomCard)).toBe(false);
    if (centred) {
      const above = railBox.y - mainBox.y;
      const below = mainBox.y + mainBox.height - (railBox.y + railBox.height);
      expect(Math.abs(above - below)).toBeLessThanOrEqual(1);
    }

    // Scrolls only when it can't fit, and then never sideways (the tooltips aren't
    // scrollable overflow).
    const scroll = await rail(page).evaluate((el) => ({
      scrolls: getComputedStyle(el).overflowY !== 'visible' && el.scrollHeight > el.clientHeight,
      sideways: getComputedStyle(el).overflowX !== 'visible' && el.scrollWidth > el.clientWidth,
      overflowX: getComputedStyle(el).overflowX,
    }));
    expect(scroll.scrolls).toBe(!fits);
    expect(scroll.sideways).toBe(false);
    if (!fits) expect(scroll.overflowX).toBe('hidden');
    if (!fits) {
      // Scrolled to the end, Redo's focus ring (2px + 2px offset) isn't clipped.
      await toolButton(page, 'Select').focus();
      await page.keyboard.press('End');
      await expect(toolButton(page, 'Redo')).toBeFocused();
      const ring = await toolButton(page, 'Redo').evaluate((button) => {
        const scroller = button.closest('[role="toolbar"]');
        if (!scroller) throw new Error('no toolbar');
        const box = scroller.getBoundingClientRect();
        const item = button.getBoundingClientRect();
        const top = box.top + scroller.clientTop;
        return {
          above: item.top - 4 - top,
          below: top + scroller.clientHeight - (item.bottom + 4),
        };
      });
      expect(ring.above).toBeGreaterThanOrEqual(-0.5);
      expect(ring.below).toBeGreaterThanOrEqual(-0.5);
    }

    const buttons = rail(page).getByRole('button');
    for (let index = 0; index < (await buttons.count()); index++) {
      const button = buttons.nth(index);
      await button.focus();
      await expect(button).toBeInViewport({ ratio: 1 });
      expect(inside(await boxOf(button), railBox)).toBe(true);
    }
  });
}

test('in the scroll fallback, a tool picked by shortcut scrolls into view', async ({ page }) => {
  // Short enough that, scrolled to Redo, the Pen button is out of view.
  await page.setViewportSize({ width: 1440, height: 420 });
  await openBoard(page);
  await toolButton(page, 'Redo').focus();
  const railBox = await boxOf(rail(page));
  expect(inside(await boxOf(toolButton(page, 'Pen')), railBox)).toBe(false);

  await page.keyboard.press('p');
  await expect(toolButton(page, 'Pen')).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(async () => inside(await boxOf(toolButton(page, 'Pen')), railBox)).toBe(true);
  await expect(toolButton(page, 'Redo')).toBeFocused();
});
