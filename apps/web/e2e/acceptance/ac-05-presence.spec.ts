import { expect, test } from '@playwright/test';
import { canCreateBoards, NO_DB_REASON } from '../database';
import {
  avatarColors,
  BLUE,
  CLAY,
  cursorOf,
  cursorPoint,
  joinLive,
  PLUM,
  pointAt,
  SAGE,
  stack,
} from '../participants';
import { acceptanceBoard } from './acceptanceBoard';

/**
 * AC-05: Presence (PRD 9). Connected participants can see other participants' names
 * and cursors; disconnected participants eventually disappear from the active
 * participant list (RT-03, RT-04).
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

  for (const [name, page] of Object.entries(everyone)) {
    await expect(stack(page)).toHaveAccessibleName(/^3 here: /);
    await expect(stack(page)).toContainText('3 here');
    // This participant first, in clay; the others in the colors they picked.
    expect(await avatarColors(page)).toEqual({
      Alice: name === 'Alice' ? CLAY : SAGE,
      Bob: name === 'Bob' ? CLAY : BLUE,
      Carol: name === 'Carol' ? CLAY : PLUM,
    });
  }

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
  await carol.context().close();
  for (const page of [alice, bob]) {
    await expect(stack(page)).toHaveAccessibleName(/^2 here: /, { timeout: 10_000 });
    expect(Object.keys(await avatarColors(page)).sort()).toEqual(['Alice', 'Bob']);
  }
  await Promise.all([alice.context().close(), bob.context().close()]);
});
