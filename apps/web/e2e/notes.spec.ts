import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import type { BoardObject, NewBoardObject } from '@nook/shared';
import { expectNoteTextRemeasuredAfterFontLoad } from './fontRemeasure';
import { stubGateway } from './syncStub';

/** Sticky notes (#12): creating, editing in place, persistence and how they look. */

interface Camera {
  x: number;
  y: number;
  zoom: number;
}

interface TestHooks {
  createObjects(objects: NewBoardObject[]): string[];
  objects(): BoardObject[];
  camera(): Camera;
  persisted(): Promise<void>;
}

type HookedWindow = Window & { __nookTest: TestHooks };

/** Konva's shapes as the tests read them through `window.Konva`. */
interface KonvaNode {
  getAttrs(): Record<string, unknown>;
  getClientRect(options?: { skipShadow?: boolean }): {
    x: number;
    y: number;
    width: number;
    height: number;
  };
  textArr: { text: string; width: number }[];
}
interface KonvaGlobal {
  stages: { getLayers(): { find(selector: string): KonvaNode[] }[] }[];
  Text: new (attrs: Record<string, unknown>) => KonvaNode;
}
type KonvaWindow = Window & { Konva: KonvaGlobal };

const rail = (page: Page) => page.getByRole('toolbar', { name: 'Tools' });
const toolButton = (page: Page, name: string) =>
  rail(page).getByRole('button', { name, exact: true });
const board = (page: Page) => page.getByRole('main', { name: 'Board' });
const editor = (page: Page) => page.getByRole('textbox', { name: 'Note text' });
/** The one-time notice that the offline cache is unavailable (#68). */
const cacheNotice = (page: Page) =>
  page
    .getByRole('region', { name: 'Notifications' })
    .getByRole('status')
    .filter({ hasText: /^Offline copy unavailable\. Your changes still sync/ });

const objects = (page: Page) =>
  page.evaluate(() => (window as unknown as HookedWindow).__nookTest.objects());
const camera = (page: Page) =>
  page.evaluate(() => (window as unknown as HookedWindow).__nookTest.camera());
const seed = (page: Page, list: NewBoardObject[]) =>
  page.evaluate(
    (items) => (window as unknown as HookedWindow).__nookTest.createObjects(items),
    list,
  );
const persisted = (page: Page) =>
  page.evaluate(() => (window as unknown as HookedWindow).__nookTest.persisted());

async function openBoard(
  page: Page,
  slug = 'notes',
  { waitUntil = 'load' }: { waitUntil?: 'load' | 'domcontentloaded' } = {},
) {
  await stubGateway(page);
  await page.route('**/api/boards/*', (route) =>
    route.fulfill({ json: { slug, displayName: 'Notes' } }),
  );
  await page.addInitScript(() => sessionStorage.setItem('nook:display-name', 'Ali'));
  await page.goto(`/b/${slug}`, { waitUntil });
  await expect(rail(page)).toBeVisible();
}

async function boardBox(page: Page) {
  const box = await board(page).boundingBox();
  if (!box) throw new Error('board not visible');
  return box;
}

/** Board-relative coordinates to page coordinates. */
async function onBoard(page: Page, x: number, y: number) {
  const box = await boardBox(page);
  return { x: box.x + x, y: box.y + y };
}

const note = (overrides: Partial<NewBoardObject> = {}): NewBoardObject =>
  ({
    type: 'sticky',
    x: 300,
    y: 200,
    w: 200,
    h: 200,
    rotation: 0,
    text: '',
    color: 'butter',
    fontSize: 16,
    ...overrides,
  }) as NewBoardObject;

const stickies = async (page: Page) =>
  (await objects(page)).filter((object) => object.type === 'sticky');

test('the sticky tool adds a note where you click and opens it for typing', async ({ page }) => {
  await openBoard(page);
  await toolButton(page, 'Sticky note').click();
  const at = await onBoard(page, 600, 400);
  await page.mouse.click(at.x, at.y);

  await expect(editor(page)).toBeFocused();
  const [created] = await stickies(page);
  expect(created).toMatchObject({ type: 'sticky', w: 200, h: 200, color: 'butter', fontSize: 16 });
  if (created?.type !== 'sticky') throw new Error('no note');
  // Centred on the click, with a tilt of at most ±2°.
  expect(created.x).toBeCloseTo(500, 0);
  expect(created.y).toBeCloseTo(300, 0);
  expect(Math.abs(created.rotation)).toBeLessThanOrEqual(2);
  // Back on select, so the next click doesn't add another note.
  await expect(toolButton(page, 'Select')).toHaveAttribute('aria-pressed', 'true');

  // Letters type into the note instead of switching tools.
  await page.keyboard.type('Skip the sign-up. Hand it over.');
  await expect(toolButton(page, 'Select')).toHaveAttribute('aria-pressed', 'true');
  await expect
    .poll(async () => (await stickies(page))[0])
    .toMatchObject({
      text: 'Skip the sign-up. Hand it over.',
    });
});

/** Where a release lands, in page coordinates. */
async function centreOf(locator: ReturnType<Page['locator']>) {
  const box = await locator.boundingBox();
  if (!box) throw new Error('not visible');
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

for (const [where, releaseAt] of [
  ['over the tool rail', (page: Page) => centreOf(toolButton(page, 'Eraser'))],
  ['over the top bar', (page: Page) => centreOf(page.getByRole('banner'))],
  ['over a zoom button', (page: Page) => centreOf(page.getByRole('button', { name: 'Zoom in' }))],
  ['outside the window', async () => ({ x: -40, y: -40 })],
] as const) {
  test(`a sticky press released ${where} adds no note and leaves no gesture behind`, async ({
    page,
  }) => {
    await openBoard(page);
    await toolButton(page, 'Sticky note').click();
    const start = await onBoard(page, 600, 400);
    const end = await releaseAt(page);
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(end.x, end.y, { steps: 5 });
    await page.mouse.up();
    expect(await stickies(page)).toHaveLength(0);

    // A later click with Select must not finish the old sticky gesture.
    await toolButton(page, 'Select').click();
    await page.mouse.click(start.x, start.y);
    expect(await stickies(page)).toHaveLength(0);
    await expect(editor(page)).toHaveCount(0);

    // And the sticky tool still works normally afterwards.
    await toolButton(page, 'Sticky note').click();
    await page.mouse.click(start.x, start.y);
    await expect.poll(async () => (await stickies(page)).length).toBe(1);
  });
}

test('double-clicking empty canvas adds a note; double-clicking a note edits it', async ({
  page,
}) => {
  await openBoard(page);
  // Above the empty board's buttons (#18), which keep their clicks.
  const at = await onBoard(page, 400, 200);
  await page.mouse.dblclick(at.x, at.y);
  await expect(editor(page)).toBeFocused();
  await page.keyboard.type('First');
  await page.keyboard.press('Escape');
  await expect(editor(page)).toHaveCount(0);
  await expect(board(page)).toBeFocused();

  // The same spot is now the note: double-click edits it rather than adding one.
  await page.mouse.dblclick(at.x + 30, at.y + 30);
  await expect(editor(page)).toHaveValue('First');
  await expect(editor(page)).toBeFocused();
  await page.keyboard.type(' note');
  expect(await stickies(page)).toHaveLength(1);
  await expect.poll(async () => (await stickies(page))[0]).toMatchObject({ text: 'First note' });
});

test('notes and their text persist across a reload', async ({ page }) => {
  await openBoard(page, 'notes-persist');

  await toolButton(page, 'Sticky note').click();
  // Above the empty board's buttons (#18), which keep their clicks.
  const first = await onBoard(page, 400, 200);
  await page.mouse.click(first.x, first.y);
  await page.keyboard.type('Made with the tool');
  await page.keyboard.press('Escape');

  const second = await onBoard(page, 800, 300);
  await page.mouse.dblclick(second.x, second.y);
  await page.keyboard.type('Made with a double-click');
  // Clicking outside ends editing too.
  const outside = await onBoard(page, 600, 600);
  await page.mouse.click(outside.x, outside.y);
  await expect(editor(page)).toHaveCount(0);

  await persisted(page);
  await page.reload();
  await expect(rail(page)).toBeVisible();
  await expect
    .poll(async () => (await stickies(page)).map((object) => 'text' in object && object.text))
    .toEqual(['Made with the tool', 'Made with a double-click']);

  // And the canvas shows them: editing one shows its stored text.
  await page.mouse.dblclick(first.x, first.y);
  await expect(editor(page)).toHaveValue('Made with the tool');
});

test('the editor lines up with the note at any zoom and tilt', async ({ page }) => {
  await openBoard(page);
  await seed(page, [note({ rotation: 2, text: 'Aligned' })]);
  await page.getByRole('button', { name: 'Zoom in' }).click();
  await page.getByRole('button', { name: 'Zoom in' }).click();
  await expect.poll(async () => (await camera(page)).zoom).toBe(1.5);

  const cam = await camera(page);
  // The note's centre on screen (rotation is small; the centre stays inside).
  const at = await onBoard(page, 400 * cam.zoom + cam.x, 300 * cam.zoom + cam.y);
  await page.mouse.dblclick(at.x, at.y);
  await expect(editor(page)).toHaveValue('Aligned');

  const rect = await page.evaluate(() => {
    const layer = (window as unknown as KonvaWindow).Konva.stages[0]?.getLayers()[1];
    return layer?.find('Rect')[0]?.getClientRect({ skipShadow: true });
  });
  if (!rect) throw new Error('note not drawn');
  const box = await boardBox(page);
  const textarea = await editor(page).boundingBox();
  if (!textarea) throw new Error('editor not visible');
  expect(Math.abs(textarea.x - box.x - rect.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(textarea.y - box.y - rect.y)).toBeLessThanOrEqual(1);
  expect(Math.abs(textarea.width - rect.width)).toBeLessThanOrEqual(1);
  expect(Math.abs(textarea.height - rect.height)).toBeLessThanOrEqual(1);

  await expect(editor(page)).toHaveCSS('font-family', /Inter Variable/);
  await expect(editor(page)).toHaveCSS('font-size', '16px');
  await expect(editor(page)).toHaveCSS('padding', '20px');
});

test('an open IME composition is not cut short by outside keys', async ({ page }) => {
  await openBoard(page);
  await seed(page, [note()]);
  const at = await onBoard(page, 400, 300);
  await page.mouse.dblclick(at.x, at.y);
  await expect(editor(page)).toBeFocused();

  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.imeSetComposition', { text: 'にほ', selectionStart: 2, selectionEnd: 2 });
  // Escape while composing belongs to the IME.
  await editor(page).evaluate((element) =>
    element.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true }),
    ),
  );
  await expect(editor(page)).toBeVisible();
  await cdp.send('Input.insertText', { text: '日本' });
  await expect(editor(page)).toHaveValue('日本');
  await expect.poll(async () => (await stickies(page))[0]).toMatchObject({ text: '日本' });
  await page.keyboard.press('Escape');
  await expect(editor(page)).toHaveCount(0);
});

/** RGB of a pixel on the objects layer, in board coordinates, plus its alpha. */
function objectPixel(page: Page, x: number, y: number) {
  return page.evaluate(
    ([px, py]) => {
      const canvas = document.querySelectorAll<HTMLCanvasElement>('.konvajs-content canvas')[1];
      const context = canvas?.getContext('2d');
      if (!canvas || !context) throw new Error('no objects layer');
      const ratio = canvas.width / canvas.getBoundingClientRect().width;
      return [...context.getImageData(px * ratio, py * ratio, 1, 1).data];
    },
    [x, y] as const,
  );
}

function tokenRgb(page: Page, token: string) {
  return page.evaluate((name) => {
    const probe = document.createElement('div');
    probe.style.color = `var(${name})`;
    document.body.append(probe);
    const match = /rgb\((\d+), (\d+), (\d+)\)/.exec(getComputedStyle(probe).color);
    probe.remove();
    return match ? match.slice(1).map(Number) : [];
  }, token);
}

test('a new note is butter with a soft shadow, like the design', async ({ page }) => {
  await openBoard(page);
  await seed(page, [note()]);
  const butter = await tokenRgb(page, '--note-butter');
  await expect.poll(() => objectPixel(page, 400, 300)).toEqual([...butter, 255]);
  // A soft shadow below the note, and nothing far from it.
  const [, , , shadowAlpha = 0] = await objectPixel(page, 400, 404);
  expect(shadowAlpha).toBeGreaterThan(0);
  expect(shadowAlpha).toBeLessThan(80);
  expect((await objectPixel(page, 400, 460))[3]).toBe(0);
});

test('note text is measured again once Inter has loaded', async ({ page }) => {
  await expectNoteTextRemeasuredAfterFontLoad(page);
});

const IDB_FAILURES = {
  throws: 'throws on open',
  errors: 'errors on open',
  'board-only': "can't open the board's own database",
} as const;

/** Makes IndexedDB fail to open, as `IDB_FAILURES` describes. Call before the board opens. */
function failIndexedDbOpen(page: Page, failure: keyof typeof IDB_FAILURES) {
  return page.addInitScript((mode) => {
    const realOpen = IDBFactory.prototype.open;
    IDBFactory.prototype.open = function open(this: IDBFactory, name: string, version?: number) {
      if (mode === 'board-only' && !name.startsWith('nook:board:')) {
        return realOpen.call(this, name, version);
      }
      if (mode === 'throws') throw new DOMException('Storage is disabled', 'SecurityError');
      const request = { error: new DOMException('Quota exceeded', 'QuotaExceededError') } as {
        error: DOMException;
        onerror?: (event: Event) => void;
      };
      setTimeout(() => request.onerror?.(new Event('error', { cancelable: true })));
      return request as unknown as IDBOpenDBRequest;
    };
  }, failure);
}

for (const failure of Object.keys(IDB_FAILURES) as (keyof typeof IDB_FAILURES)[]) {
  test(`the board still works in memory when IndexedDB ${IDB_FAILURES[failure]}`, async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await failIndexedDbOpen(page, failure);
    await openBoard(page);
    await expect(cacheNotice(page)).toBeVisible();

    await toolButton(page, 'Sticky note').click();
    // Above the empty board's buttons (#18), which keep their clicks.
    const at = await onBoard(page, 500, 200);
    await page.mouse.click(at.x, at.y);
    await page.keyboard.type('Still here');
    await expect.poll(async () => (await stickies(page))[0]).toMatchObject({ text: 'Still here' });
    // Give any stray IndexedDB promise time to reject.
    await page.waitForTimeout(300);
    expect(errors).toEqual([]);
  });
}

test('the offline-cache notice waits until the participant has joined the board (#68)', async ({
  page,
}) => {
  await failIndexedDbOpen(page, 'throws');
  await stubGateway(page);
  await page.route('**/api/boards/*', (route) =>
    route.fulfill({ json: { slug: 'notes-join', displayName: 'Notes' } }),
  );
  await page.goto('/b/notes-join');
  const yourName = page.getByRole('textbox', { name: 'Your name' });
  await expect(yourName).toBeVisible();
  // The cache gave up long ago; the join card is all there is to see.
  await page.waitForTimeout(500);
  await expect(cacheNotice(page)).toHaveCount(0);
  await yourName.fill('Ali');
  await page.getByRole('button', { name: 'Enter the nook' }).click();
  await expect(cacheNotice(page)).toBeVisible();
});

test('the board with a note open for editing has no axe violations', async ({ page }) => {
  await openBoard(page);
  await seed(page, [note({ text: 'Accessible' })]);
  const at = await onBoard(page, 400, 300);
  await page.mouse.dblclick(at.x, at.y);
  await expect(editor(page)).toBeFocused();
  const results = await new AxeBuilder({ page }).analyze();
  expect(results.violations.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
});

test('the last keystrokes survive leaving the page right after Escape (#68)', async ({ page }) => {
  await openBoard(page, 'notes-leave');
  const typed: string[] = [];
  // About half of these were lost before each write committed at once (Chromium), so
  // several rounds make a regression all but certain to show.
  for (let round = 0; round < 6; round++) {
    await toolButton(page, 'Sticky note').click();
    const at = await onBoard(page, 200 + round * 150, 200);
    await page.mouse.click(at.x, at.y);
    typed.push(`Round ${round}`);
    await page.keyboard.type(typed[round] ?? '');
    await page.keyboard.press('Escape');
    await page.goto('/b/notes-leave');
    await expect(rail(page)).toBeVisible();
    await expect
      .poll(async () => (await stickies(page)).map((object) => 'text' in object && object.text))
      .toEqual(typed);
  }
});
