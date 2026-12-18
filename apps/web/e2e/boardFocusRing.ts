import { expect, test, type Page } from '@playwright/test';
import { board, click, onBoard } from './selectionBoard';
import { boardRing, rail, RING, twoNotesFirstSelected } from './shortcutFocusBoard';
import { stubGateway } from './syncStub';

/**
 * The board's focus ring across every way focus can reach it (#78): shown when a key
 * moved focus to the board, never when a pointer did. Each case starts from one prior
 * focus and makes one move. Shared by Chromium and WebKit.
 */

/** Where focus is afterwards: on the board with the ring, on it without, or elsewhere. */
type Outcome = 'ring' | 'plain' | 'elsewhere';

const topBar = (page: Page) => page.getByRole('banner');
const exportButton = (page: Page) => topBar(page).getByRole('button', { name: 'Export' });
const selectionBar = (page: Page) => page.getByRole('toolbar', { name: 'Selection' });
const fontSize = (page: Page) => selectionBar(page).getByRole('button', { name: 'Font size' });
const menu = (page: Page) => page.getByRole('menu');

const blurAll = (page: Page) =>
  page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());

/**
 * The focus before the move, each on two notes with the first selected (a click on it,
 * so the board starts with focus from a pointer). `tabKey` is the key that walks to
 * the board from there.
 */
const PRIOR: Record<string, { set(page: Page): Promise<void>; tabKey: 'Tab' | 'Shift+Tab' }> = {
  nothing: { set: blurAll, tabKey: 'Tab' },
  'the board by keyboard': {
    async set(page) {
      await rail(page).getByRole('button', { name: 'Select', exact: true }).focus();
      await page.keyboard.press('Escape');
      expect(await boardRing(page)).toBe(RING);
    },
    tabKey: 'Shift+Tab',
  },
  'the board by pointer': {
    async set(page) {
      await expect(board(page)).toBeFocused();
      expect(await boardRing(page)).toBe('none');
    },
    tabKey: 'Shift+Tab',
  },
  'a note editor': {
    async set(page) {
      const at = await onBoard(page, 200, 200);
      await page.mouse.dblclick(at.x, at.y);
      await expect(page.getByRole('textbox', { name: 'Note text' })).toBeFocused();
    },
    tabKey: 'Shift+Tab',
  },
  'a control by keyboard': {
    async set(page) {
      // The toolbar shows a frame after the selection: Tab before that skips it.
      await expect(selectionBar(page)).toBeVisible();
      await page.keyboard.press('Tab');
      await expect(selectionBar(page).getByRole('button').first()).toBeFocused();
    },
    tabKey: 'Shift+Tab',
  },
  'the Export menu opened by keyboard': {
    async set(page) {
      await exportButton(page).focus();
      await page.keyboard.press('ArrowDown');
      await expect(menu(page).getByRole('menuitem').first()).toBeFocused();
    },
    tabKey: 'Tab',
  },
  'the sizes opened by keyboard': {
    async set(page) {
      await fontSize(page).focus();
      await page.keyboard.press('Enter');
      await expect(fontSize(page)).toHaveAttribute('aria-expanded', 'true');
      await expect(fontSize(page)).toBeFocused();
    },
    tabKey: 'Shift+Tab',
  },
  'the Export menu opened by click': {
    async set(page) {
      await exportButton(page).click();
      await expect(menu(page).getByRole('menuitem').first()).toBeFocused();
    },
    tabKey: 'Tab',
  },
  'the sizes opened by click': {
    async set(page) {
      await fontSize(page).click();
      await expect(fontSize(page)).toHaveAttribute('aria-expanded', 'true');
      await expect(board(page)).toBeFocused();
    },
    tabKey: 'Shift+Tab',
  },
};
type Prior = keyof typeof PRIOR;

/** Walks with `key` until the board has focus, leaving it first if it has it already. */
async function tabToBoard(page: Page, key: 'Tab' | 'Shift+Tab') {
  const onBoardNow = () => board(page).evaluate((element) => element === document.activeElement);
  if (await onBoardNow()) await page.keyboard.press(key === 'Tab' ? 'Shift+Tab' : 'Tab');
  for (let presses = 0; presses < 30; presses++) {
    await page.keyboard.press(key);
    if (await onBoardNow()) return;
  }
  throw new Error(`${key} never reached the board`);
}

const clickButton = (
  page: Page,
  scope: (page: Page) => ReturnType<Page['getByRole']>,
  name: string,
) => scope(page).getByRole('button', { name, exact: true }).click();

/** The moves: pointer presses on and off the board, and keys. */
const MOVES: Record<string, (page: Page, prior: Prior) => Promise<void>> = {
  'a canvas press': (page) => click(page, 700, 500),
  'a rail button press': (page) => clickButton(page, rail, 'Select'),
  'a zoom button press': (page) =>
    clickButton(page, (p) => p.getByRole('group', { name: 'Zoom' }), 'Zoom in'),
  'a selection-toolbar Duplicate press': (page) => clickButton(page, selectionBar, 'Duplicate'),
  'a selection-toolbar Delete press': (page) => clickButton(page, selectionBar, 'Delete'),
  'a top-bar button press': (page) => clickButton(page, topBar, 'Copy link'),
  'a press on the title': (page) => topBar(page).getByRole('heading').click(),
  'an Export button press': (page) => exportButton(page).click(),
  'an Export menu item press': (page) => menu(page).getByRole('menuitem', { name: /^PNG/ }).click(),
  Escape: (page) => page.keyboard.press('Escape'),
  'Tab or Shift+Tab': (page, prior) => tabToBoard(page, PRIOR[prior]?.tabKey ?? 'Tab'),
};
type Move = keyof typeof MOVES;

/**
 * Where focus ends for each prior focus and move. Pointer moves never show the ring;
 * keys that move focus to the board always do. Missing: unreachable (no selection
 * toolbar while a note is being edited, no menu items while the Export menu is closed).
 */
const OUTCOMES: Record<Prior, Partial<Record<Move, Outcome>>> = {
  nothing: {
    'a canvas press': 'plain',
    'a rail button press': 'elsewhere',
    'a zoom button press': 'elsewhere',
    'a selection-toolbar Duplicate press': 'elsewhere',
    'a selection-toolbar Delete press': 'elsewhere',
    'a top-bar button press': 'elsewhere',
    'a press on the title': 'elsewhere',
    'an Export button press': 'elsewhere',
    Escape: 'elsewhere',
    'Tab or Shift+Tab': 'ring',
  },
  'the board by keyboard': {
    'a canvas press': 'plain',
    'a rail button press': 'plain',
    'a zoom button press': 'plain',
    'a selection-toolbar Duplicate press': 'plain',
    'a selection-toolbar Delete press': 'plain',
    'a top-bar button press': 'plain',
    'a press on the title': 'elsewhere',
    'an Export button press': 'elsewhere',
    Escape: 'ring',
    'Tab or Shift+Tab': 'ring',
  },
  'the board by pointer': {
    'a canvas press': 'plain',
    'a rail button press': 'plain',
    'a zoom button press': 'plain',
    'a selection-toolbar Duplicate press': 'plain',
    'a selection-toolbar Delete press': 'plain',
    'a top-bar button press': 'plain',
    'a press on the title': 'elsewhere',
    'an Export button press': 'elsewhere',
    Escape: 'plain',
    'Tab or Shift+Tab': 'ring',
  },
  'a note editor': {
    'a canvas press': 'plain',
    'a rail button press': 'plain',
    'a zoom button press': 'plain',
    'a top-bar button press': 'plain',
    'a press on the title': 'elsewhere',
    'an Export button press': 'elsewhere',
    Escape: 'ring',
    'Tab or Shift+Tab': 'ring',
  },
  'a control by keyboard': {
    'a canvas press': 'plain',
    'a rail button press': 'elsewhere',
    'a zoom button press': 'elsewhere',
    'a selection-toolbar Duplicate press': 'elsewhere',
    'a selection-toolbar Delete press': 'plain',
    'a top-bar button press': 'elsewhere',
    'a press on the title': 'elsewhere',
    'an Export button press': 'elsewhere',
    Escape: 'ring',
    'Tab or Shift+Tab': 'ring',
  },
  'the Export menu opened by keyboard': {
    'a canvas press': 'plain',
    'a rail button press': 'plain',
    'a zoom button press': 'plain',
    'a selection-toolbar Duplicate press': 'plain',
    'a selection-toolbar Delete press': 'plain',
    'a top-bar button press': 'plain',
    'a press on the title': 'elsewhere',
    'an Export button press': 'elsewhere',
    'an Export menu item press': 'elsewhere',
    Escape: 'elsewhere',
    'Tab or Shift+Tab': 'ring',
  },
  'the sizes opened by keyboard': {
    'a canvas press': 'plain',
    'a rail button press': 'plain',
    'a zoom button press': 'plain',
    'a selection-toolbar Duplicate press': 'elsewhere',
    'a selection-toolbar Delete press': 'plain',
    'a top-bar button press': 'plain',
    'a press on the title': 'elsewhere',
    'an Export button press': 'elsewhere',
    Escape: 'elsewhere',
    'Tab or Shift+Tab': 'ring',
  },
  'the Export menu opened by click': {
    'a canvas press': 'plain',
    'a rail button press': 'plain',
    'a zoom button press': 'plain',
    'a selection-toolbar Duplicate press': 'plain',
    'a selection-toolbar Delete press': 'plain',
    'a top-bar button press': 'plain',
    'a press on the title': 'elsewhere',
    'an Export button press': 'plain',
    'an Export menu item press': 'plain',
    Escape: 'ring',
    'Tab or Shift+Tab': 'ring',
  },
  'the sizes opened by click': {
    'a canvas press': 'plain',
    'a rail button press': 'plain',
    'a zoom button press': 'plain',
    'a selection-toolbar Duplicate press': 'plain',
    'a selection-toolbar Delete press': 'plain',
    'a top-bar button press': 'plain',
    'a press on the title': 'elsewhere',
    'an Export button press': 'elsewhere',
    Escape: 'plain',
    'Tab or Shift+Tab': 'ring',
  },
};

async function expectOutcome(page: Page, outcome: Outcome) {
  if (outcome === 'elsewhere') await expect(board(page)).not.toBeFocused();
  else await expect(board(page)).toBeFocused();
  expect(await boardRing(page)).toBe(outcome === 'ring' ? RING : 'none');
}

/** Opens the join card for a board with no name saved for this tab, and types a name. */
async function openJoinCard(page: Page) {
  await stubGateway(page);
  await page.route('**/api/boards/*', (route) =>
    route.fulfill({ json: { slug: 'join-ring', displayName: 'Join ring' } }),
  );
  await page.goto('/b/join-ring');
  const name = page.getByRole('textbox', { name: 'Your name' });
  await name.fill('');
  // Typed, as a person would: the keys make the browsers' next focus look keyboard-driven.
  await name.pressSequentially('Sara');
}

/** Declares one test per reachable prior focus and move, plus the joins and keyboard Delete. */
export function describeBoardFocusRing(suffix: string) {
  for (const [prior, outcomes] of Object.entries(OUTCOMES)) {
    for (const [move, outcome] of Object.entries(outcomes)) {
      if (!outcome) continue;
      test(`ring from ${prior}, then ${move}: ${outcome}${suffix}`, async ({ page }) => {
        await twoNotesFirstSelected(page);
        await PRIOR[prior]?.set(page);
        await MOVES[move]?.(page, prior);
        await expectOutcome(page, outcome);
      });
    }
  }

  test(`ring after joining with a click: plain${suffix}`, async ({ page }) => {
    await openJoinCard(page);
    await page.getByRole('button', { name: 'Enter the nook' }).click();
    await expectOutcome(page, 'plain');
  });

  test(`ring after joining with Enter in the name: ring${suffix}`, async ({ page }) => {
    await openJoinCard(page);
    await page.getByRole('textbox', { name: 'Your name' }).press('Enter');
    await expectOutcome(page, 'ring');
  });

  test(`ring after joining with Enter on the button: ring${suffix}`, async ({ page }) => {
    await openJoinCard(page);
    await page.getByRole('button', { name: 'Enter the nook' }).focus();
    await page.keyboard.press('Enter');
    await expectOutcome(page, 'ring');
  });

  test(`ring after the toolbar's Delete from the keyboard: ring${suffix}`, async ({ page }) => {
    await twoNotesFirstSelected(page);
    await PRIOR['a control by keyboard']?.set(page);
    await page.keyboard.press('End');
    await expect(selectionBar(page).getByRole('button', { name: 'Delete' })).toBeFocused();
    await page.keyboard.press('Enter');
    await expectOutcome(page, 'ring');
  });
}
