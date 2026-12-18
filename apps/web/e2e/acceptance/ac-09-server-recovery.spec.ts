import { expect, test } from '@playwright/test';
import { createBoard, hasLocalDb, NO_DB_REASON, storedObjects } from '../database';
import { addNote, expectSameBoard, joinBoard, pill, texts } from '../participants';
import { RestartableApi } from './restartableApi';

/**
 * AC-09: Server Recovery (PRD 9). The application server restarts; existing board
 * data remains intact; participants can reconnect and resume collaboration.
 *
 * Everyone's board socket goes to a server this test starts, stops and starts again
 * (`restartableApi.ts`).
 */

test.skip(!hasLocalDb && !process.env.CI, NO_DB_REASON);

let api: RestartableApi | undefined;
test.afterEach(() => api?.stop());

test('AC-09: after a server restart the board is intact and everyone reconnects and carries on', async ({
  browser,
}) => {
  test.setTimeout(90_000);
  api = await RestartableApi.start();
  const server = api;
  const slug = await createBoard();
  // Held back after the restart until a newcomer has seen what the server kept.
  let reconnect = true;
  const setup = (context: Parameters<RestartableApi['route']>[0]) =>
    server.route(context, () => reconnect);
  const alice = await joinBoard(browser, slug, { name: 'Alice', setup });
  const bob = await joinBoard(browser, slug, { name: 'Bob', setup });
  await Promise.all([expect(pill(alice)).toHaveText('Live'), expect(pill(bob)).toHaveText('Live')]);
  await addNote(alice, 300, 300, 'before restart');
  await expect.poll(() => texts(bob)).toEqual(['before restart']);
  await expect.poll(async () => (await storedObjects(slug)).length).toBe(1);

  // The server goes down: both lose it, and Bob keeps working on his own.
  reconnect = false;
  await server.stop();
  for (const page of [alice, bob]) await expect(pill(page)).not.toHaveText('Live');
  await addNote(bob, 700, 300, 'while down');

  // Back up, it has the board as it was: a newcomer with nothing cached loads it.
  await server.start();
  const carol = await joinBoard(browser, slug, { name: 'Carol', setup: (c) => server.route(c) });
  await expect(pill(carol)).toHaveText('Live');
  await expect.poll(() => texts(carol)).toEqual(['before restart']);

  // Alice and Bob reconnect on their own and carry on with Carol.
  reconnect = true;
  for (const page of [alice, bob]) {
    await expect(pill(page)).toHaveText('Live', { timeout: 20_000 });
  }
  await addNote(alice, 500, 500, 'after restart');
  const all = ['after restart', 'before restart', 'while down'];
  for (const page of [alice, bob, carol]) await expect.poll(() => texts(page)).toEqual(all);
  await expectSameBoard(alice, bob);
  await expectSameBoard(carol, alice);
  await Promise.all([alice, bob, carol].map((page) => page.context().close()));
});
