import { expect, test } from '@playwright/test';
import { canCreateBoards, NO_DB_REASON } from '../database';
import {
  avatarColors,
  BLUE,
  CLAY,
  cursorOf,
  cursorPoint,
  hereList,
  joinLive,
  PLUM,
  pointAt,
  SAGE,
  stack,
} from '../participants';
import { smokeBaseUrl } from '../remote';
import { acceptanceBoard } from './acceptanceBoard';

/**
 * AC-05: Presence (PRD 9). Connected participants can see other participants' names
 * and cursors; disconnected participants eventually disappear from the active
 * participant list (RT-03, RT-04).
 *
 * Here the board is the test's alone, so counts and palette slots are exact. In the
 * production smoke a stray tab may share the board, so there the checks hold with
 * others present: the three see each other, agree on each one's color, and a leave
 * drops the count by exactly one.
 */

test.skip(!canCreateBoards && !process.env.CI, NO_DB_REASON);

test('AC-05: participants see each other’s names, colors and moving cursors; one who leaves goes', async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const slug = await acceptanceBoard('ac05');
  const alice = await joinLive(browser, slug, 'Alice');
  const bob = await joinLive(browser, slug, 'Bob');
  const carol = await joinLive(browser, slug, 'Carol');
  const everyone = { Alice: alice, Bob: bob, Carol: carol };

  const names = Object.keys(everyone);
  const exact = !smokeBaseUrl;

  const views: Record<string, Record<string, string>> = {};
  for (const [name, page] of Object.entries(everyone)) {
    if (exact) {
      await expect(stack(page)).toHaveAccessibleName(/^3 here: /);
      await expect(stack(page)).toContainText('3 here');
    } else {
      await expect
        .poll(async () => (await hereList(page)).names)
        .toEqual(expect.arrayContaining(names));
    }
    // This participant sees themselves in clay.
    views[name] = await avatarColors(page);
    expect(views[name]?.[name]).toBe(CLAY);
  }
  // Each one's color is the same for everyone else, not clay, and their own.
  const colorOf = Object.fromEntries(
    names.map((name) => {
      const seen = names.filter((other) => other !== name).map((other) => views[other]?.[name]);
      expect(new Set(seen).size).toBe(1);
      expect(seen[0]).not.toBe(CLAY);
      return [name, seen[0]];
    }),
  );
  expect(new Set(Object.values(colorOf)).size).toBe(names.length);
  // Joining one after another, each once Live, they took the next free colors.
  if (exact) expect(colorOf).toEqual({ Alice: SAGE, Bob: BLUE, Carol: PLUM });

  for (const [name, page] of Object.entries(everyone)) {
    const watchers = Object.entries(everyone).filter(([other]) => other !== name);
    for (const [x, y] of [
      [300, 250],
      [700, 450],
    ] as const) {
      await pointAt(page, x, y);
      for (const [, watcher] of watchers) {
        await expect(cursorOf(watcher, name)).toBeVisible();
        await expect(cursorOf(watcher, name)).toContainText(name);
        await expect.poll(() => cursorPoint(watcher, name)).toEqual({ x, y });
      }
    }
    // Off the canvas (onto the top bar), the cursor goes for everyone else.
    await page.getByRole('banner').hover();
    for (const [, watcher] of watchers) await expect(cursorOf(watcher, name)).toHaveCount(0);
  }
  // Nobody sees their own cursor drawn back at them.
  for (const [name, page] of Object.entries(everyone)) {
    await expect(cursorOf(page, name)).toHaveCount(0);
  }

  // Carol leaves. The gateway drops a closed socket's presence for everyone at once;
  // awareness's own 30 s timeout is only the fallback for a socket that never closes.
  const before = await Promise.all([alice, bob].map(async (page) => (await hereList(page)).count));
  await carol.context().close();
  for (const [i, page] of [alice, bob].entries()) {
    await expect
      .poll(() => hereList(page), { timeout: 10_000 })
      .toEqual({ count: (before[i] ?? 0) - 1, names: expect.not.arrayContaining(['Carol']) });
    if (exact) expect(Object.keys(await avatarColors(page)).sort()).toEqual(['Alice', 'Bob']);
  }
  await Promise.all([alice.context().close(), bob.context().close()]);
});
