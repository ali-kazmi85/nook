import { expect, test, type WebSocketRoute } from '@playwright/test';
import { boardObjects as objects, boardPersisted as persisted } from './boardState';
import { canCreateBoards, createBoard, NO_DB_REASON } from './database';
import {
  addNote,
  avatarColors,
  board,
  CLAY,
  count,
  cursorOf,
  expectSameBoard,
  joinBoard,
  joinLive,
  PHONE,
  pill,
  pointAt,
  SAGE,
  stack,
  statusesSinceLive,
  texts,
} from './participants';
import { editingTag, remoteOutlines } from './presenceBoard';

/**
 * The sync provider (#20) and presence (#21, #22) against the real gateway: every
 * participant is its own browser context, connected through the Vite proxy, or
 * straight to a deployed build with `E2E_BASE_URL` (#67, `e2e/remote.ts`) (RT-04,
 * RT-05, RT-06, RT-07, RT-08, RT-10). The PRD's acceptance criteria themselves
 * (AC-02 … AC-05, AC-07) are the acceptance suite's, in `acceptance/` (#26).
 */

test.skip(!canCreateBoards && !process.env.CI, NO_DB_REASON);
// One test at a time: the gateway allows 16 open sockets per IP, and every
// participant here is a socket from the same machine.
test.describe.configure({ mode: 'default' });

test('a planned server close (4000) reconnects without any status change', async ({ browser }) => {
  const slug = await createBoard();
  const sockets: { page: WebSocketRoute; server: WebSocketRoute }[] = [];
  // Passes every frame through to the real gateway, so the test can close the page side.
  const alice = await joinBoard(browser, slug, {
    setup: (context) =>
      context.routeWebSocket(/\/api\/sync\//, (page) => {
        sockets.push({ page, server: page.connectToServer() });
      }),
  });
  const bob = await joinBoard(browser, slug);
  await expect(pill(alice)).toHaveText('Live');
  await expect.poll(() => sockets.length).toBe(1);

  const [rotated] = sockets;
  if (!rotated) throw new Error('no socket');
  await rotated.page.close({ code: 4000, reason: 'rotate' });
  await rotated.server.close();
  await expect.poll(() => sockets.length).toBe(2);

  await addNote(bob, 400, 300, 'after the rotation');
  await expect.poll(() => texts(alice)).toEqual(['after the rotation']);
  await addNote(alice, 700, 300, 'alice after it too');
  await expect.poll(() => texts(bob)).toEqual(['after the rotation', 'alice after it too']);
  // Well past the 1 s after which a real disconnect would show.
  await alice.waitForTimeout(1_500);
  expect(await statusesSinceLive(alice)).toEqual(['live']);
  await Promise.all([alice.context().close(), bob.context().close()]);
});

test('edits cached while the gateway is out of reach survive a reload and sync once it is back', async ({
  browser,
}) => {
  const slug = await createBoard();
  let reachable = false;
  const alice = await joinBoard(browser, slug, {
    setup: (context) =>
      context.routeWebSocket(/\/api\/sync\//, (socket) => {
        if (reachable) socket.connectToServer();
        else void socket.close();
      }),
  });
  await addNote(alice, 400, 300, 'kept in the cache');
  await persisted(alice);
  await alice.reload();
  await expect(alice.getByRole('toolbar', { name: 'Tools' })).toBeVisible();
  await expect.poll(() => texts(alice)).toEqual(['kept in the cache']);
  await expect(pill(alice)).not.toHaveText('Live');

  const bob = await joinBoard(browser, slug);
  await expect(pill(bob)).toHaveText('Live');
  await persisted(bob);
  expect(await texts(bob)).toEqual([]);

  reachable = true;
  await expect(pill(alice)).toHaveText('Live', { timeout: 15_000 });
  await expect.poll(() => texts(bob)).toEqual(['kept in the cache']);
  await expectSameBoard(bob, alice);
  await Promise.all([alice.context().close(), bob.context().close()]);
});

/** `#RRGGBB` as the `rgb(r, g, b)` that computed styles report. */
function hexToRgb(hex: string): string {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  return `rgb(${r}, ${g}, ${b})`;
}

// Remote selection (#22, RT-05).
test('others see a selection outline and an "is editing" tag in the selector’s color, gone when they deselect or stop (RT-05)', async ({
  browser,
}) => {
  const slug = await createBoard();
  const alice = await joinLive(browser, slug, 'Alice');
  const bob = await joinLive(browser, slug, 'Bob');
  await expect(stack(alice)).toHaveAccessibleName(/^2 here: /);

  await addNote(alice, 400, 400, 'Plan');
  await expect.poll(async () => (await objects(bob)).length).toBe(1);
  const [note] = await objects(bob);
  if (note?.type !== 'sticky') throw new Error('expected a note');
  const box = await board(alice).boundingBox();
  if (!box) throw new Error('board not visible');
  const center = { x: box.x + note.x + note.w / 2, y: box.y + note.y + note.h / 2 };
  const empty = { x: box.x + 1100, y: box.y + 200 };

  // Selected: Bob sees the note outlined in Alice's color (sage), around it; Alice
  // sees no outline of her own.
  await alice.mouse.click(center.x, center.y);
  await expect.poll(() => remoteOutlines(bob)).toHaveLength(1);
  const [outline] = await remoteOutlines(bob);
  expect(outline?.color).toBe(SAGE);
  expect(outline?.box.x).toBeLessThan(note.x);
  expect(outline?.box.y).toBeLessThan(note.y);
  expect((outline?.box.x ?? 0) + (outline?.box.width ?? 0)).toBeGreaterThan(note.x + note.w);
  expect((outline?.box.y ?? 0) + (outline?.box.height ?? 0)).toBeGreaterThan(note.y + note.h);
  expect(await remoteOutlines(alice)).toEqual([]);
  await expect(editingTag(bob, 'Alice')).toHaveCount(0);

  // Deselected: the outline goes.
  await alice.mouse.click(empty.x, empty.y);
  await expect.poll(() => remoteOutlines(bob)).toEqual([]);

  // Editing: the tag shows above the note, in sage, with the outline.
  await alice.mouse.dblclick(center.x, center.y);
  await expect(alice.getByRole('textbox', { name: 'Note text' })).toBeFocused();
  await expect(editingTag(bob, 'Alice')).toHaveText('Alice is editing');
  await expect(editingTag(bob, 'Alice')).toHaveCSS('background-color', hexToRgb(SAGE));
  const bobBoard = await board(bob).boundingBox();
  const tag = await editingTag(bob, 'Alice').boundingBox();
  if (!bobBoard || !tag) throw new Error('tag not visible');
  expect(tag.y + tag.height).toBeLessThanOrEqual(bobBoard.y + note.y);
  expect(tag.x).toBeLessThan(bobBoard.x + note.x + note.w);
  expect(tag.x + tag.width).toBeGreaterThan(bobBoard.x + note.x + note.w);
  expect((await remoteOutlines(bob)).map((o) => o.color)).toEqual([SAGE]);

  // Done editing: tag and outline go.
  await alice.keyboard.press('Escape');
  await expect(editingTag(bob, 'Alice')).toHaveCount(0);
  await expect.poll(() => remoteOutlines(bob)).toEqual([]);
  await Promise.all([alice.context().close(), bob.context().close()]);
});

test('the same participant in two tabs counts once', async ({ browser }) => {
  const slug = await createBoard();
  const participantId = 'e2e-same-person-twice';
  const first = await joinLive(browser, slug, 'Alice', { participantId });
  const bob = await joinLive(browser, slug, 'Bob');
  const second = await joinLive(browser, slug, 'Alice', { participantId });

  for (const page of [first, second, bob]) {
    await expect(stack(page)).toHaveAccessibleName(/^2 here: /);
  }
  // Both of Alice's tabs show as her one color to Bob, and her other tab's pointer
  // isn't a stranger's cursor to her.
  expect(await avatarColors(bob)).toEqual({ Bob: CLAY, Alice: SAGE });
  await pointAt(second, 400, 300);
  await expect(cursorOf(bob, 'Alice')).toBeVisible();
  await expect(cursorOf(first, 'Alice')).toHaveCount(0);
  await Promise.all([first, second, bob].map((page) => page.context().close()));
});

test('on a phone (390×844) the top bar counts who is here, and the count drops as they leave', async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const slug = await createBoard();
  const alice = await joinLive(browser, slug, 'Alice', { viewport: PHONE });
  await expect(count(alice)).toHaveAccessibleName('Just you so far');
  await expect(count(alice)).toHaveText('1');
  await expect(stack(alice)).toBeHidden();

  const bob = await joinLive(browser, slug, 'Bob', { viewport: PHONE });
  const carol = await joinLive(browser, slug, 'Carol', { viewport: PHONE });
  for (const page of [alice, bob, carol]) {
    await expect(count(page)).toHaveAccessibleName('3 here');
    await expect(count(page)).toHaveText('3');
  }

  await carol.context().close();
  for (const page of [alice, bob]) {
    await expect(count(page)).toHaveAccessibleName('2 here', { timeout: 35_000 });
    await expect(count(page)).toHaveText('2');
  }
  await bob.context().close();
  await expect(count(alice)).toHaveAccessibleName('Just you so far', { timeout: 35_000 });
  await alice.context().close();
});

test('a nudge with the arrows from the canvas reaches the other participant (#78)', async ({
  browser,
}) => {
  const slug = await createBoard();
  const alice = await joinLive(browser, slug, 'Alice');
  const bob = await joinLive(browser, slug, 'Bob');
  await addNote(alice, 300, 300, 'Nudge me');
  await expect.poll(async () => (await texts(bob)).includes('Nudge me')).toBe(true);
  const [placed] = await objects(alice);
  if (!placed) throw new Error('no note');

  // The rail's Sticky note button had focus; clicking the note hands keys to the board.
  const box = await board(alice).boundingBox();
  if (!box) throw new Error('board not visible');
  await alice.mouse.click(box.x + placed.x + 20, box.y + placed.y + 20);
  await expect(board(alice)).toBeFocused();
  await alice.keyboard.press('ArrowRight');
  await alice.keyboard.press('Shift+ArrowDown');

  await expect
    .poll(async () => (await objects(bob)).map(({ x, y }) => ({ x, y })))
    .toEqual([{ x: placed.x + 1, y: placed.y + 10 }]);
  await Promise.all([alice, bob].map((page) => page.context().close()));
});
