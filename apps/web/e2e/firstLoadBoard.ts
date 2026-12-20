import { addNotes } from '@nook/shared/test-fixtures';
import { getObjectsMap, META_KEY, SyncCloseCode } from '@nook/shared';
import { expect, type Browser, type BrowserContext, type Page } from '@playwright/test';
import * as Y from 'yjs';
import { createBoard, storeUpdate } from './database';
import { DESKTOP, pill } from './participants';

/**
 * A first load slower than the heartbeat's 25 s (#152). On a slow link a large sync
 * step 2 took longer than that to arrive in one frame, and the client gave up on the
 * socket (4408) every time. The gateway now sends it in pieces, each a sign of life.
 */

/** Text notes the seeded boards hold, so a test can see the whole board arrived. */
export const NOTES = 12;
const MB = 1_000_000;

/**
 * A stored board of about `bytes`: `NOTES` short notes on screen, padded with meta
 * strings, which nothing renders, so the canvas stays cheap however large the board.
 */
export async function seededBoard(bytes: number): Promise<SeededBoard> {
  const slug = await createBoard();
  const doc = new Y.Doc();
  const ids = addNotes(doc, new Array<number>(NOTES).fill(8));
  const objects = getObjectsMap(doc);
  doc.transact(() =>
    ids.forEach((id, i) => {
      objects.get(id)?.set('x', 120 + (i % 6) * 220);
      objects.get(id)?.set('y', 120 + Math.floor(i / 6) * 240);
    }),
  );
  const meta = doc.getMap(META_KEY);
  for (let i = 0; Y.encodeStateAsUpdate(doc).byteLength < bytes; i++) {
    doc.transact(() => {
      for (let n = 0; n < 50; n++) meta.set(`filler-${i}-${n}`, 'm'.repeat(10_000));
    });
  }
  await storeUpdate(slug, Y.encodeStateAsUpdate(doc));
  return { slug, metaEntries: meta.size };
}

/**
 * A seeded board: its slug, and how many meta strings it holds. Those were written
 * last, so they arrive in the last pieces: a client holding all of them got the whole
 * board, not just the notes in the first piece.
 */
export interface SeededBoard {
  slug: string;
  metaEntries: number;
}

/** Megabytes, as the issue's table gives board sizes. */
export const mb = (n: number) => n * MB;

/** What a page's board sockets did: how many opened, and the codes the client closed them with. */
export interface SocketLog {
  opened: number;
  /** Close codes the client itself sent (4408 is its heartbeat giving up). */
  clientCloses: () => Promise<number[]>;
  /** When the last frame arrived on any of its board sockets (ms since the epoch). */
  lastFrameAt: number;
  /** Bytes of frames received on its board sockets. */
  bytes: number;
}

/**
 * Opens the board in a new context, as `name`, after `setup` has had the page (to
 * throttle it, say), logging its sockets and every status the top bar shows.
 */
export async function joinSlowly(
  browser: Browser,
  slug: string,
  name: string,
  setup: (page: Page, context: BrowserContext) => Promise<void> = async () => undefined,
): Promise<{ page: Page; sockets: SocketLog }> {
  const context = await browser.newContext({ viewport: DESKTOP });
  const page = await context.newPage();
  await setup(page, context);
  const sockets: SocketLog = {
    opened: 0,
    lastFrameAt: 0,
    bytes: 0,
    clientCloses: () =>
      page.evaluate(() => (window as unknown as { __closes: number[] }).__closes.slice()),
  };
  page.on('websocket', (ws) => {
    if (!ws.url().includes('/api/sync/')) return;
    sockets.opened += 1;
    ws.on('framereceived', ({ payload }) => {
      sockets.lastFrameAt = Date.now();
      sockets.bytes += payload.length;
    });
  });
  await page.addInitScript((n) => {
    sessionStorage.setItem('nook:display-name', n);
    const closes: number[] = [];
    const log: string[] = [];
    // The meta entries the doc held each time the top bar turned Live.
    const metaAtLive: number[] = [];
    Object.assign(window, { __closes: closes, __statusLog: log, __metaAtLive: metaAtLive });
    const close = WebSocket.prototype.close;
    WebSocket.prototype.close = function (code?: number, reason?: string) {
      if (code !== undefined) closes.push(code);
      close.call(this, code, reason);
    };
    new MutationObserver(() => {
      const status = document.querySelector('header [data-status]')?.getAttribute('data-status');
      if (!status || log.at(-1) === status) return;
      log.push(status);
      const hooks = (window as unknown as { __nookTest?: { metaEntries(): number } }).__nookTest;
      if (status === 'live' && hooks) metaAtLive.push(hooks.metaEntries());
    }).observe(document, { subtree: true, childList: true, attributes: true });
  }, name);
  await page.goto(`/b/${slug}`);
  return { page, sockets };
}

/** How many meta entries the page's doc holds now. */
export const metaEntries = (page: Page) =>
  page.evaluate(() =>
    (window as unknown as { __nookTest: { metaEntries(): number } }).__nookTest.metaEntries(),
  );

/** The meta entries the doc held each time the top bar turned Live. */
export const metaAtLive = (page: Page) =>
  page.evaluate(() => (window as unknown as { __metaAtLive: number[] }).__metaAtLive.slice());

/** The statuses the page's top bar showed, in order, repeats collapsed. */
export const statusLog = (page: Page) =>
  page.evaluate(() => (window as unknown as { __statusLog: string[] }).__statusLog.slice());

/**
 * Throttles the page's network through Chromium's DevTools protocol, both ways, to
 * `mbps` megabits a second (WebSocket frames included), or not at all for null. 0 stalls it: open
 * sockets stay open but deliver next to nothing. Chromium only.
 */
export async function throttle(
  page: Page,
  mbps: number | null,
): Promise<(next: number | null) => Promise<void>> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Network.enable');
  const set = async (next: number | null) => {
    // -1 turns throttling off; 1 byte a second is as close to a stall as it goes.
    const bytes = next === null ? -1 : Math.max(1, (next * MB) / 8);
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: next === null ? 0 : 20,
      downloadThroughput: bytes,
      uploadThroughput: bytes,
    });
  };
  await set(mbps);
  return set;
}

/**
 * A link paced at `mbps` megabits a second for the context's board sockets, frame by
 * frame and in order, as a slow connection delivers them: a frame arrives only once its
 * bytes would have, and frames behind it wait. For WebKit, which Playwright can't
 * throttle through CDP. Pages' frames go to the gateway unpaced.
 *
 * Returns a switch that stalls the link (true) and lets it go again (false): while
 * stalled, nothing more reaches the page on any board socket, heartbeat replies
 * included, as on a connection gone dead with the socket still open.
 */
export async function pacedLink(
  context: BrowserContext,
  mbps: number,
): Promise<(stalled: boolean) => void> {
  let gate = Promise.resolve();
  let release: () => void = () => undefined;
  await context.routeWebSocket(/\/api\/sync\//, (page) => {
    const server = page.connectToServer();
    let tail = Promise.resolve();
    server.onMessage((message) => {
      const bytes = typeof message === 'string' ? message.length : message.byteLength;
      const ms = (bytes * 8 * 1000) / (mbps * MB);
      tail = tail
        .then(() => gate)
        .then(() => new Promise((resolve) => setTimeout(resolve, ms)))
        .then(() => page.send(message))
        .catch(() => undefined);
    });
  });
  return (stalled) => {
    release();
    if (stalled) {
      gate = new Promise((resolve) => {
        release = resolve;
      });
    }
  };
}

/**
 * While the download is under way the top bar says Syncing (#242), and from then on
 * only Live: never Reconnecting or Offline while pieces are arriving.
 */
export async function expectSyncingUntilLive(page: Page) {
  const log = await statusLog(page);
  expect(log.slice(log.indexOf('syncing'))).toEqual(['syncing', 'live']);
}

/**
 * The client went Live on its first socket, never gave up on it, and held the whole
 * board when it did: the notes, and every meta string, which come last.
 */
export async function expectLiveFirstTime(
  page: Page,
  sockets: SocketLog,
  minBytes: number,
  board: SeededBoard,
) {
  await expect(pill(page)).toHaveText('Live', { timeout: 90_000 });
  expect(await metaAtLive(page)).toEqual([board.metaEntries]);
  expect(await sockets.clientCloses()).not.toContain(SyncCloseCode.deadSocket);
  expect(sockets.opened).toBe(1);
  expect(await statusLog(page)).not.toContain('offline');
  expect(sockets.bytes).toBeGreaterThan(minBytes);
  const texts = await page.evaluate(
    () =>
      (window as unknown as { __nookTest: { objects(): { type: string }[] } }).__nookTest
        .objects()
        .filter((o) => o.type === 'sticky').length,
  );
  expect(texts).toBe(NOTES);
}
