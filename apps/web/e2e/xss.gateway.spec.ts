import { randomUUID } from 'node:crypto';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { boardObjects } from './boardState';
import { hasLocalDb, NO_DB_REASON } from './database';
import { note, onBoard, seed } from './selectionBoard';

/**
 * User text is never markup (#24, ADR-007 "Text is rendered on canvas, never as
 * HTML"). Payloads go into a board name, two display names, a note and a shape label,
 * travel through the real gateway between two participants, and must show as their
 * literal text everywhere they appear: the top bar, the join card, the participants
 * list, cursor and editing tags, and the text editor. The test fails if any payload
 * runs (a dialog, `window.__xss`, a CSP violation) or turns into an element. The
 * SPA's CSP would also stop inline handlers, so the DOM check is what catches markup.
 */

test.skip(!hasLocalDb && !process.env.CI, NO_DB_REASON);
test.describe.configure({ mode: 'default' });

const BOARD_NAME = `<img src=x onerror=alert(1)><script>x</script> ${randomUUID().slice(0, 8)}`;
const ALICE = '<img src=x onerror=__xss=1>';
const BOB = '<svg onload=alert(3)>';
const NOTE = '<script>window.__xss=1</script><img src=x onerror="alert(4)"> javascript:alert(5)';
const LABEL = '<svg><script>alert(6)</script></svg><iframe src="javascript:alert(7)">';

/** A regular expression matching `text` literally. */
const literally = (text: string) => new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));

/** Elements a payload would create if it were parsed as HTML. */
const INJECTED = 'img[src="x"], [onerror], [onload], iframe, svg script, script:not([src])';

interface Watch {
  dialogs: string[];
}

/** Opens a page that records dialogs and CSP violations, and marks `window.__xss`. */
async function watchedPage(browser: Browser, name: string | null): Promise<[Page, Watch]> {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const watch: Watch = { dialogs: [] };
  page.on('dialog', (dialog) => {
    watch.dialogs.push(dialog.message());
    void dialog.dismiss();
  });
  await page.addInitScript((displayName) => {
    const violations: string[] = [];
    Object.assign(window, { __violations: violations });
    document.addEventListener('securitypolicyviolation', (event) =>
      violations.push(`${event.violatedDirective} ${event.blockedURI}`),
    );
    if (displayName !== null) sessionStorage.setItem('nook:display-name', displayName);
  }, name);
  return [page, watch];
}

async function expectInert(page: Page, watch: Watch) {
  expect(watch.dialogs).toEqual([]);
  const found = await page.evaluate((selector) => {
    const w = window as unknown as { __xss?: unknown; __violations: string[] };
    return {
      xss: w.__xss,
      violations: w.__violations,
      injected: [...document.querySelectorAll(selector)].map((el) => el.outerHTML),
    };
  }, INJECTED);
  expect(found).toEqual({ xss: undefined, violations: [], injected: [] });
}

test('markup in board names, display names, notes and labels renders as inert text', async ({
  browser,
}) => {
  test.setTimeout(60_000);
  const [alice, aliceWatch] = await watchedPage(browser, ALICE);
  const created = await alice.request.post('/api/boards', { data: { name: BOARD_NAME } });
  expect(created.status()).toBe(201);
  const { slug, displayName } = (await created.json()) as { slug: string; displayName: string };
  expect(displayName).toBe(BOARD_NAME);

  await alice.goto(`/b/${slug}`);
  const [bob, bobWatch] = await watchedPage(browser, BOB);
  await bob.goto(`/b/${slug}`);
  for (const page of [alice, bob]) {
    await expect(page.getByRole('banner').getByRole('status')).toHaveText('Live');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(BOARD_NAME);
  }

  await seed(alice, [
    note(200, 200, { text: NOTE }),
    {
      type: 'rect',
      x: 600,
      y: 200,
      w: 240,
      h: 120,
      rotation: 0,
      text: LABEL,
      color: 'ink',
      dashed: false,
    },
  ]);
  await expect
    .poll(async () => (await boardObjects(bob)).map((o) => 'text' in o && o.text))
    .toEqual([NOTE, LABEL]);

  // Alice's cursor and name reach Bob: the cursor tag and the participants list.
  const over = await onBoard(alice, 500, 500);
  await alice.mouse.move(over.x, over.y, { steps: 3 });
  const cursor = bob.locator('[data-remote-cursor]');
  await expect(cursor).toHaveText(ALICE);
  await expect(bob.getByRole('group', { name: /^2 here: / })).toHaveAccessibleName(
    literally(ALICE),
  );
  await expect(alice.getByRole('group', { name: /^2 here: / })).toHaveAccessibleName(
    literally(BOB),
  );

  // Alice edits the note: her editor holds the text, Bob sees her editing tag.
  const inNote = await onBoard(alice, 300, 300);
  await alice.mouse.dblclick(inNote.x, inNote.y);
  await expect(alice.getByRole('textbox', { name: 'Note text' })).toHaveValue(NOTE);
  await expect(bob.locator('[data-remote-editing]')).toHaveText(`${ALICE} is editing`);

  // Someone opening the link without a name sees the board name on the join card.
  const [carol, carolWatch] = await watchedPage(browser, null);
  await carol.goto(`/b/${slug}`);
  await expect(carol.getByRole('dialog').getByRole('heading', { level: 1 })).toHaveText(BOARD_NAME);

  await expectInert(alice, aliceWatch);
  await expectInert(bob, bobWatch);
  await expectInert(carol, carolWatch);
  await Promise.all([alice, bob, carol].map((page) => page.context().close()));
});
