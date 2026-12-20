import { expect, test } from '@playwright/test';
import { boardPersisted as persisted } from '../boardState';
import { canCreateBoards, createBoard, NO_DB_REASON } from '../database';
import {
  addNote,
  DESKTOP,
  expectSameBoard,
  expectStatus,
  joinBoard,
  PHONE,
  statusesSinceLive,
  texts,
} from '../participants';

/**
 * AC-07: Network Recovery (PRD 9). A participant temporarily loses connectivity;
 * other participants continue working; the disconnected participant reconnects and
 * receives all missed updates without duplicating operations (RT-06, RT-08, RT-10).
 */

test.skip(!canCreateBoards && !process.env.CI, NO_DB_REASON);

for (const phone of [false, true]) {
  test(`AC-07: edits made apart converge after a network loss, with the status ${
    phone ? 'dot at 390×844' : 'pill'
  } going Live → Offline → (Reconnecting →) Live`, async ({ browser }) => {
    const slug = await createBoard();
    const alice = await joinBoard(browser, slug, { viewport: phone ? PHONE : DESKTOP });
    const bob = await joinBoard(browser, slug);
    await expectStatus(alice, 'Live', phone);
    await addNote(bob, 300, 200, 'before');
    await expect.poll(() => texts(alice)).toEqual(['before']);

    await alice.context().setOffline(true);
    await expectStatus(alice, 'Offline', phone);
    await addNote(bob, 300, 500, 'bob while alice is away');
    await addNote(alice, 200, 400, 'alice offline');
    await expect.poll(() => texts(bob)).toEqual(['before', 'bob while alice is away']);
    await persisted(alice);
    expect(await texts(alice)).toEqual(['alice offline', 'before']);

    await alice.context().setOffline(false);
    await expectStatus(alice, 'Live', phone);
    const all = ['alice offline', 'before', 'bob while alice is away'];
    for (const page of [alice, bob]) await expect.poll(() => texts(page)).toEqual(all);
    await expectSameBoard(bob, alice);
    // Back online, a new 1 s grace starts. A resync that takes longer (the round trip to
    // a deployment far away, or a loaded machine: #108) shows Reconnecting until it
    // syncs, as RT-10 intends, or Syncing once the gateway's step 1 is in (#242). Never
    // anything else, and it must end Live.
    expect([
      ['live', 'offline', 'live'],
      ['live', 'offline', 'reconnecting', 'live'],
      ['live', 'offline', 'syncing', 'live'],
      ['live', 'offline', 'reconnecting', 'syncing', 'live'],
    ]).toContainEqual(await statusesSinceLive(alice));

    // The server holds each edit once: a newcomer loads exactly the same board.
    const carol = await joinBoard(browser, slug);
    await expect.poll(() => texts(carol)).toEqual(all);
    await expectSameBoard(carol, alice);
    await Promise.all([alice, bob, carol].map((page) => page.context().close()));
  });
}
