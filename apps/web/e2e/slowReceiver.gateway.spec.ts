import { once } from 'node:events';
import { createServer, connect, type Server, type Socket } from 'node:net';
import { expect, test, type BrowserContext } from '@playwright/test';
import { RestartableApi } from './acceptance/restartableApi';
import { boardObjects, boardPersisted } from './boardState';
import { createBoard, hasLocalDb, NO_DB_REASON } from './database';
import { docBytes, drawStrokes, penStrokes, strokeCount } from './largeBacklogBoard';
import { expectStatus, joinLive } from './participants';

/**
 * A slow receiver of a large backlog stays on its socket (#175). Alice's offline
 * strokes go out paced at her upload burst and are relayed to Bob just as fast; Bob's
 * link stops reading meanwhile. The gateway used to close Bob with 1013 once he was
 * 4 MB behind, and he reconnected. Now he falls behind (`ws_behind`), is sent nothing
 * more, and is caught up from the live doc once his link reads again (`ws_caught_up`).
 *
 * The test runs its own API (`RestartableApi`) to read the gateway's log. Bob's board
 * socket goes through a TCP relay the test can stop reading from, so the gateway's own
 * send queue fills, as on a slow link; throttling in the browser wouldn't push back on
 * the gateway.
 */

test.skip(!hasLocalDb && !process.env.CI, NO_DB_REASON);

/** About 14 MB of strokes: past the 4 MB cap plus what the loopback buffers hold. */
const STROKES = 400;

/** A TCP relay to the API that can stop reading from it, and counts the connections made. */
async function stoppableLink(apiPort: number) {
  const pairs: { client: Socket; upstream: Socket }[] = [];
  let reading = true;
  const server: Server = createServer((client) => {
    const upstream = connect(apiPort, '127.0.0.1');
    pairs.push({ client, upstream });
    client.on('data', (chunk) => upstream.write(chunk));
    upstream.on('data', (chunk) => client.write(chunk));
    if (!reading) upstream.pause();
    const end = () => {
      client.destroy();
      upstream.destroy();
    };
    client.on('close', end).on('error', end);
    upstream.on('close', end).on('error', end);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  return {
    port: address.port,
    get connections() {
      return pairs.length;
    },
    stop() {
      reading = false;
      for (const { upstream } of pairs) upstream.pause();
    },
    resume() {
      reading = true;
      for (const { upstream } of pairs) upstream.resume();
    },
    close() {
      for (const { client, upstream } of pairs) {
        client.destroy();
        upstream.destroy();
      }
      server.close();
    },
  };
}

/** Sends the context's board sockets through the relay, forwarding the gateway's close codes. */
async function routeThrough(context: BrowserContext, port: number, closes: number[]) {
  await context.routeWebSocket(/\/api\/sync\//, (page) => {
    const { pathname, search } = new URL(page.url());
    const server = new WebSocket(`ws://127.0.0.1:${port}${pathname}${search}`);
    server.binaryType = 'arraybuffer';
    const early: Uint8Array<ArrayBuffer>[] = [];
    page.onMessage((received) => {
      if (typeof received === 'string') return;
      const message = new Uint8Array(received);
      if (server.readyState === WebSocket.OPEN) server.send(message);
      else early.push(message);
    });
    server.addEventListener('open', () => {
      for (const message of early.splice(0)) server.send(message);
    });
    server.addEventListener('message', ({ data }: MessageEvent<ArrayBuffer>) => {
      page.send(Buffer.from(data));
    });
    server.addEventListener('close', ({ code, reason }) => {
      closes.push(code);
      void page.close({ code, reason }).catch(() => undefined);
    });
    page.onClose(() => server.close());
  });
}

test('a participant whose link stops reading while a large backlog syncs is caught up on its first socket', async ({
  browser,
}) => {
  test.setTimeout(150_000);
  const api = await RestartableApi.start();
  const link = await stoppableLink(api.port);
  try {
    const slug = await createBoard();
    const alice = await joinLive(browser, slug, 'Alice', { setup: (c) => api.route(c) });
    const bobCloses: number[] = [];
    const bob = await joinLive(browser, slug, 'Bob', {
      setup: (c) => routeThrough(c, link.port, bobCloses),
    });
    expect(link.connections).toBe(1);

    await alice.context().setOffline(true);
    await expectStatus(alice, 'Offline', false);
    const strokes = penStrokes(STROKES);
    expect(docBytes(strokes)).toBeGreaterThan(12_000_000);
    await drawStrokes(alice, strokes);
    await boardPersisted(alice);

    link.stop();
    await alice.context().setOffline(false);
    // Until the gateway is the cap behind on Bob's socket: before #175 it closed him then.
    const capReached = (e: Record<string, unknown>) =>
      e.event === 'ws_behind' || e.event === 'ws_slow_consumer';
    await expect.poll(() => api.events().some(capReached), { timeout: 20_000 }).toBe(true);
    link.resume();

    await expect.poll(() => strokeCount(bob), { timeout: 60_000 }).toBe(STROKES);
    expect(await boardObjects(bob)).toEqual(await boardObjects(alice));
    const events = api.events();
    expect(events.filter((e) => e.event === 'ws_slow_consumer')).toEqual([]);
    expect(events.some((e) => e.event === 'ws_behind')).toBe(true);
    expect(events.some((e) => e.event === 'ws_caught_up')).toBe(true);
    // Bob never lost his socket: one connection, nothing closed, still Live.
    expect(link.connections).toBe(1);
    expect(bobCloses).toEqual([]);
    await expectStatus(bob, 'Live', false);
    await Promise.all([alice.context().close(), bob.context().close()]);
  } finally {
    link.close();
    await api.stop();
  }
});
