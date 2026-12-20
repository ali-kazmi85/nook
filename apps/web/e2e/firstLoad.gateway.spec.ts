import { MAX_TEXT_LENGTH, SyncCloseCode } from '@nook/shared';
import { expect, test, type Page } from '@playwright/test';
import { boardObjects } from './boardState';
import { hasLocalDb, NO_DB_REASON, storedObjects } from './database';
import {
  expectLiveFirstTime,
  expectSyncingUntilLive,
  joinSlowly,
  mb,
  NOTES,
  seededBoard,
  metaAtLive,
  metaEntries,
  statusLog,
  throttle,
} from './firstLoadBoard';
import { addNote, joinLive, pill } from './participants';

/**
 * A first load over a slow link takes longer than the heartbeat's 25 s (#152), in
 * Chromium, whose DevTools protocol throttles WebSocket frames too. The rows QA found
 * failing on #24 now load; a socket that stalls mid-download is still given up on.
 * While pieces arrive the top bar says Syncing, not Reconnecting (#242).
 */

test.skip(!hasLocalDb && !process.env.CI, NO_DB_REASON);
// One test at a time: the gateway allows 16 open sockets per IP, and each test needs its link.
test.describe.configure({ mode: 'default' });

const stickies = async (page: Page) =>
  (await boardObjects(page)).filter((o) => o.type === 'sticky').length;

test('20 MB over 5 Mbit/s and 12 MB over 3 Mbit/s each say Syncing, go Live on their first socket, and stay in sync', async ({
  browser,
}) => {
  test.setTimeout(150_000);
  const rows = [
    { bytes: mb(20), mbps: 5 },
    { bytes: mb(12), mbps: 3 },
  ];
  const boards = await Promise.all(rows.map((row) => seededBoard(row.bytes)));
  // Both downloads take over 30 s: longer than the heartbeat's 25 s, so in one frame
  // each would be given up on (4408) and retried until the pill said Offline.
  for (const { bytes, mbps } of rows) expect((bytes * 8) / (mbps * 1_000_000)).toBeGreaterThan(30);
  const joiners = await Promise.all(
    rows.map((row, i) =>
      joinSlowly(browser, boards[i]?.slug ?? '', `Slow ${i}`, async (page) => {
        await throttle(page, row.mbps);
      }),
    ),
  );

  await Promise.all(
    joiners.map(async ({ page, sockets }, i) => {
      const [row, board] = [rows[i], boards[i]];
      if (!row || !board) throw new Error('no row');
      // Shown while the download is under way (#242), for the 30 s and more it takes.
      await expect(pill(page)).toHaveText('Syncing', { timeout: 20_000 });
      await expectLiveFirstTime(page, sockets, row.bytes, board);
      await expectSyncingUntilLive(page);
    }),
  );

  // The socket stays usable: a note from someone on a fast link reaches the slow joiner.
  const [first] = joiners;
  if (!first) throw new Error('no joiner');
  const bob = await joinLive(browser, boards[0]?.slug ?? '', 'Bob');
  await addNote(bob, 300, 600, 'from bob');
  await expect.poll(() => stickies(first.page), { timeout: 20_000 }).toBe(NOTES + 1);
  expect(await first.sockets.clientCloses()).not.toContain(SyncCloseCode.deadSocket);
  await Promise.all([...joiners.map(({ page }) => page.context().close()), bob.context().close()]);
});

test('a download that stalls mid-step 2 says Syncing, then Reconnecting once given up on (4408) 25 s after its last frame, and loads once the link is back', async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const { slug, metaEntries: seeded } = await seededBoard(mb(4));
  let link: (mbps: number | null) => Promise<void> = async () => undefined;
  const { page, sockets } = await joinSlowly(browser, slug, 'Stalled', async (p) => {
    link = await throttle(p, 2);
  });

  // Some pieces arrive, then nothing more: the socket stays open with the rest in flight.
  await expect.poll(() => sockets.bytes, { timeout: 30_000 }).toBeGreaterThan(mb(1));
  await expect(pill(page)).toHaveText('Syncing');
  await link(0);
  await expect
    .poll(() => sockets.clientCloses(), { timeout: 60_000 })
    .toContain(SyncCloseCode.deadSocket);
  const silentFor = Date.now() - sockets.lastFrameAt;
  expect(silentFor).toBeGreaterThanOrEqual(24_000);
  expect(silentFor).toBeLessThan(45_000);
  expect(await statusLog(page)).not.toContain('live');
  // Syncing didn't hide the failure (#242): the top bar says so while the link is down.
  await expect(pill(page)).toHaveText(/^(Reconnecting|Offline)$/);
  const stalled = await statusLog(page);
  expect(stalled).toContain('syncing');
  expect(['reconnecting', 'offline']).toContain(stalled.at(-1));

  await link(null);
  await expect(pill(page)).toHaveText('Live', { timeout: 30_000 });
  expect(sockets.opened).toBeGreaterThanOrEqual(2);
  expect(await stickies(page)).toBe(NOTES);
  expect(await metaAtLive(page)).toEqual([seeded]);
  await page.context().close();
});

test('rolling back a refused change fetches a 12 MB board over 3 Mbit/s without the heartbeat giving up (#148)', async ({
  browser,
}) => {
  test.setTimeout(150_000);
  const { slug, metaEntries: seeded } = await seededBoard(mb(12));
  let link: (mbps: number | null) => Promise<void> = async () => undefined;
  const { page: alice, sockets } = await joinSlowly(browser, slug, 'Alice', async (p) => {
    link = await throttle(p, null);
  });
  await expect(pill(alice)).toHaveText('Live', { timeout: 30_000 });
  const bob = await joinLive(browser, slug, 'Bob');
  await link(3);

  // One note over the text limit, as a modified client makes it: refused (4422), then
  // rolled back by fetching the board, about 32 s over this link.
  const fetchStart = Date.now();
  await alice.evaluate(
    (length) =>
      (
        window as unknown as { __nookTest: { addNotesUnchecked(l: number[]): string[] } }
      ).__nookTest.addNotesUnchecked([length]),
    MAX_TEXT_LENGTH + 1,
  );
  await expect(alice.getByRole('alert')).toHaveText(/Your latest change wasn’t saved/);

  // The first socket, the fetch, and the one the fetched doc syncs on: no 4408 retries.
  await expect.poll(() => sockets.opened, { timeout: 90_000, intervals: [50] }).toBe(3);
  // Handed over with the whole board: the meta strings came in the fetch's last pieces,
  // and a handover on an earlier piece would leave most still on their way.
  expect(await metaEntries(alice)).toBe(seeded);
  await expect(pill(alice)).toHaveText('Live');
  expect(Date.now() - fetchStart).toBeGreaterThan(25_000);
  expect(await sockets.clientCloses()).not.toContain(SyncCloseCode.deadSocket);
  expect(await statusLog(alice)).not.toContain('offline');
  await expect.poll(async () => (await boardObjects(alice)).length).toBe(NOTES);
  expect(await boardObjects(alice)).toEqual(await storedObjects(slug));

  // And it keeps receiving on the handed-over socket.
  await addNote(bob, 300, 600, 'after the rollback');
  await expect.poll(() => stickies(alice), { timeout: 20_000 }).toBe(NOTES + 1);
  await Promise.all([alice.context().close(), bob.context().close()]);
});
