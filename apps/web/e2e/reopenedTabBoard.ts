import { SyncMessage } from '@nook/shared';
import { expect, test, type BrowserContext, type WebSocketRoute } from '@playwright/test';
import { messageYjsSyncStep2 } from 'y-protocols/sync';
import { boardPersisted } from './boardState';
import { createBoard, hasLocalDb, NO_DB_REASON, storedObjects } from './database';
import { docBytes, drawStrokes, penStrokes, strokeCount } from './largeBacklogBoard';
import { expectStatus, joinLive } from './participants';

/**
 * A reopened tab sends the gateway only what it lacks (issue 176). QA on issue 147 saw
 * a Chromium tab reopened during a 15 MB transfer send its whole cached backlog, though
 * the server had about 60% of it: the cache load landed between the gateway's sync step
 * 1 and step 2, and went out whole. Here the gateway's step 2 is held back and the
 * board's cache only opens once it is, so the load lands exactly there, in Chromium and
 * WebKit alike.
 */

/** Strokes the server already has, and strokes only the earlier tab's cache holds. */
const ONLINE = 30;
const OFFLINE = 10;

type GateWindow = Window & { __releaseCache(): void };

/** Holds back the board cache's open until the test calls `window.__releaseCache()`. */
async function gateCacheOpen(context: BrowserContext): Promise<void> {
  await context.addInitScript(() => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    Object.assign(window, { __releaseCache: release });
    const realOpen = IDBFactory.prototype.open;
    IDBFactory.prototype.open = function open(this: IDBFactory, name: string, version?: number) {
      const request = realOpen.call(this, name, version);
      if (!name.startsWith('nook:board:')) return request;
      // The board sets `onsuccess`: run it only once the gate opens.
      Object.defineProperty(request, 'onsuccess', {
        configurable: true,
        set(handler: (event: Event) => void) {
          request.addEventListener('success', (event) => {
            void gate.then(() => handler.call(request, event));
          });
        },
      });
      return request;
    };
  });
}

/** The board's sockets in `context`, passed through to the gateway and watched. */
interface Relay {
  /** Bytes the page has sent to the gateway. */
  sentBytes(): number;
  /** Whether a gateway step 2 is being held back. */
  holding(): boolean;
  /** Delivers what was held back, in order, and stops holding. */
  release(): void;
}

const isStepTwo = (message: Buffer) =>
  message[0] === SyncMessage.sync && message[1] === messageYjsSyncStep2;

/**
 * Relays the context's board sockets to the gateway, counting what the page sends, and
 * holds back the gateway's first step 2 (and whatever follows it) until `release`.
 */
async function relay(context: BrowserContext): Promise<Relay> {
  let sent = 0;
  let hold = true;
  const held: { page: WebSocketRoute; message: string | Buffer }[] = [];
  let heldStepTwo = false;
  await context.routeWebSocket(/\/api\/sync\//, (page) => {
    const server = page.connectToServer();
    page.onMessage((message) => {
      sent += typeof message === 'string' ? Buffer.byteLength(message) : message.byteLength;
      server.send(message);
    });
    server.onMessage((message) => {
      if (hold && typeof message !== 'string' && isStepTwo(message)) heldStepTwo = true;
      if (hold && heldStepTwo) held.push({ page, message });
      else page.send(message);
    });
  });
  return {
    sentBytes: () => sent,
    holding: () => heldStepTwo,
    release: () => {
      hold = false;
      for (const { page, message } of held.splice(0)) page.send(message);
    },
  };
}

export function describeReopenedTab(): void {
  test.skip(!hasLocalDb && !process.env.CI, NO_DB_REASON);
  test.describe.configure({ mode: 'default' });

  test('a reopened tab whose cache loads after the handshake sends only what the server lacks', async ({
    browser,
  }) => {
    test.setTimeout(90_000);
    const slug = await createBoard();
    const bob = await joinLive(browser, slug, 'Bob');
    const earlier = await joinLive(browser, slug, 'Alice');
    const context = earlier.context();

    const online = penStrokes(ONLINE);
    await drawStrokes(earlier, online);
    await expect.poll(async () => (await storedObjects(slug)).length).toBe(ONLINE);
    await context.setOffline(true);
    await expectStatus(earlier, 'Offline', false);
    const offline = penStrokes(OFFLINE).map((stroke) => ({ ...stroke, x: stroke.x + 2_000 }));
    await drawStrokes(earlier, offline);
    await boardPersisted(earlier);
    await earlier.close();
    await context.setOffline(false);

    await gateCacheOpen(context);
    const sockets = await relay(context);
    await context.addInitScript(() => sessionStorage.setItem('nook:display-name', 'Alice'));
    const alice = await context.newPage();
    await alice.goto(`/b/${slug}`);
    // The gateway's step 1 went through; its step 2 waits. Now the cache loads.
    await expect.poll(() => sockets.holding()).toBe(true);
    await alice.evaluate(() => (window as unknown as GateWindow).__releaseCache());
    await expect.poll(() => strokeCount(alice)).toBe(ONLINE + OFFLINE);
    sockets.release();
    await expectStatus(alice, 'Live', false);

    await expect.poll(() => strokeCount(bob), { timeout: 20_000 }).toBe(ONLINE + OFFLINE);
    await expect
      .poll(async () => (await storedObjects(slug)).length, { timeout: 20_000 })
      .toBe(ONLINE + OFFLINE);
    await alice.waitForTimeout(1_000);
    const sent = sockets.sentBytes();
    const whole = docBytes([...online, ...offline]);
    // The offline strokes, plus room for the handshake, presence and heartbeats: not
    // the whole cached backlog again.
    expect(sent).toBeLessThan(docBytes(offline) + 32 * 1024);
    expect(sent).toBeLessThan(whole / 2);
    await expect(alice.getByRole('alert')).toHaveCount(0);
    await Promise.all([bob, alice].map((page) => page.context().close()));
  });
}
