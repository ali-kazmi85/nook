import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { expect, test, type Page } from '@playwright/test';
import { RestartableApi } from './acceptance/restartableApi';
import { createBoard, hasLocalDb, NO_DB_REASON } from './database';

/**
 * The gateway refuses sockets opened by other sites (ADR-013, #149), and the boards API
 * their requests (#227), through the real stack: the page's WebSocket and fetches go
 * through the Vite preview proxy to the local API.
 * The foreign page is served by the test itself. Chromium's Local Network Access
 * checks would block that page's socket to localhost before it reached the gateway, so
 * they're off here: a deployed gateway isn't on the visitor's local network, so only
 * the gateway's own check stands between it and another site. A local server with no
 * Origin check is the control: the same page reaching it proves the browser let the
 * socket out, so only the gateway can have refused the board's.
 */

test.skip(!hasLocalDb && !process.env.CI, NO_DB_REASON);

const FOREIGN = 'http://foreign-site.test';

test.use({ launchOptions: { args: ['--disable-features=LocalNetworkAccessChecks'] } });

/** RFC 6455's GUID for the handshake's `Sec-WebSocket-Accept`. */
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/** A local WebSocket endpoint that accepts every upgrade and records each `Origin`. */
async function openEndpoint(): Promise<{ url: string; origins: string[]; close(): void }> {
  const origins: string[] = [];
  const sockets: Duplex[] = [];
  const server = createServer((_req, res) => res.writeHead(426).end());
  server.on('upgrade', (req, socket) => {
    origins.push(String(req.headers.origin));
    sockets.push(socket);
    const accept = createHash('sha1')
      .update(`${String(req.headers['sec-websocket-key'])}${WS_GUID}`)
      .digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    socket.on('error', () => undefined);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `ws://127.0.0.1:${port}/`,
    origins,
    close() {
      // Upgraded sockets are no longer the server's, so it can't close them itself.
      for (const socket of sockets) socket.destroy();
      server.close();
    },
  };
}

/** Opens the board's socket from the page: `open` once upgraded, `refused` if it fails. */
function openSocket(page: Page, url: string): Promise<'open' | 'refused'> {
  return page.evaluate(
    (url) =>
      new Promise<'open' | 'refused'>((resolve) => {
        const ws = new WebSocket(url);
        ws.addEventListener('open', () => {
          ws.close();
          resolve('open');
        });
        ws.addEventListener('error', () => resolve('refused'));
      }),
    url,
  );
}

test('a page on another site cannot open a board socket; the app on its own origin can', async ({
  page,
  baseURL,
}) => {
  const slug = await createBoard();
  const socketUrl = new URL(`/api/sync/${slug}`, baseURL);
  socketUrl.protocol = 'ws:';
  const control = await openEndpoint();

  await page.route(`${FOREIGN}/**`, (route) =>
    route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>other site</title>' }),
  );
  await page.goto(`${FOREIGN}/`);
  expect(await page.evaluate(() => location.origin)).toBe(FOREIGN);
  try {
    // The control: the browser lets this page's sockets reach localhost.
    expect(await openSocket(page, control.url)).toBe('open');
    expect(control.origins).toEqual([FOREIGN]);
  } finally {
    control.close();
  }
  expect(await openSocket(page, socketUrl.href)).toBe('refused');

  await page.goto('/');
  expect(await openSocket(page, socketUrl.href)).toBe('open');
});

test("the API logs the foreign page's refused socket as ws_origin_refused", async ({ page }) => {
  // A cold API start may take up to STARTUP_MS (30 s) on its own, as in AC-09.
  test.setTimeout(90_000);
  // An API of the test's own, so its log can be read; the page connects to it directly.
  const api = await RestartableApi.start();
  try {
    const slug = await createBoard();
    await page.route(`${FOREIGN}/**`, (route) =>
      route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>other site</title>' }),
    );
    await page.goto(`${FOREIGN}/`);
    const url = `ws://127.0.0.1:${api.port}/api/sync/${slug}`;
    expect(await openSocket(page, url)).toBe('refused');
    await expect
      .poll(() => api.events().filter((event) => event.event === 'ws_origin_refused'))
      .toEqual([
        {
          event: 'ws_origin_refused',
          instance: expect.any(String),
          reason: 'not_allowed',
          scheme: 'http',
          host: 'foreign-site.test',
        },
      ]);
  } finally {
    await api.stop();
  }
});

/** Serves the foreign page from the test itself and opens it. */
async function openForeignPage(page: Page): Promise<void> {
  await page.route(`${FOREIGN}/**`, (route) =>
    route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>other site</title>' }),
  );
  await page.goto(`${FOREIGN}/`);
  expect(await page.evaluate(() => location.origin)).toBe(FOREIGN);
}

/** `POST /api/boards` from the page, as the app sends it: the status, or `failed`. */
function postBoard(page: Page, url: string, name: string): Promise<number | 'failed'> {
  return page.evaluate(
    ({ url, name }) =>
      fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name }),
      }).then(
        (res) => res.status,
        () => 'failed' as const,
      ),
    { url, name },
  );
}

test('a page on another site cannot create boards; the app on its own origin can', async ({
  page,
  baseURL,
}) => {
  const name = `origin-${Date.now().toString(36)}`;
  const url = new URL('/api/boards', baseURL).href;

  await openForeignPage(page);
  // The request goes to the API with the page's own headers (Origin included), and its
  // answer comes back to the page as is: Playwright's fulfilled responses skip the CORS
  // checks, so the page sees the API's own status. Without the Origin check that was a
  // 201 and a new board; a failed preflight alone would show here as a failed fetch.
  await page.route(url, async (route) => route.fulfill({ response: await route.fetch() }));
  expect(await postBoard(page, url, name)).toBe(403);
  await page.unroute(url);

  await page.goto('/');
  expect((await page.request.get(`/api/boards/${name}`)).status()).toBe(404);
  expect(await postBoard(page, url, name)).toBe(201);
  expect(
    await page.evaluate((path) => fetch(path).then((res) => res.status), `/api/boards/${name}`),
  ).toBe(200);
});

test("another site's requests are refused before the REST limit and logged as rest_origin_refused", async ({
  page,
}) => {
  test.setTimeout(90_000);
  const api = await RestartableApi.start();
  try {
    const slug = await createBoard();
    const base = `http://127.0.0.1:${api.port}/api/boards`;
    await openForeignPage(page);
    expect(await postBoard(page, base, slug)).toBe('failed');
    // More than the 120 a minute REST limit (ADR-007), as images or no-cors fetches,
    // which carry no Origin, only `Sec-Fetch-Site: cross-site`.
    // The responses fail the page either way (the API's Cross-Origin-Resource-Policy);
    // the log below shows each request reached the API.
    await page.evaluate(async (url) => {
      await Promise.allSettled(Array.from({ length: 130 }, () => fetch(url, { mode: 'no-cors' })));
    }, `${base}/${slug}`);

    await expect
      .poll(() => api.events().filter((event) => event.event === 'rest_origin_refused').length)
      .toBe(131);
    const refusals = api.events().filter((event) => event.event === 'rest_origin_refused');
    expect(refusals[0]).toEqual({
      event: 'rest_origin_refused',
      reason: 'not_allowed',
      scheme: 'http',
      host: 'foreign-site.test',
    });
    expect(refusals.slice(1)).toEqual(
      Array.from({ length: 130 }, () => ({ event: 'rest_origin_refused', reason: 'cross_site' })),
    );
    // None of them spent this address's REST budget.
    expect((await fetch(`${base}/${slug}`)).status).toBe(200);
  } finally {
    await api.stop();
  }
});

test('the board goes Live from its own origin', async ({ page }) => {
  const slug = await createBoard();
  await page.addInitScript(() => sessionStorage.setItem('nook:display-name', 'Ali'));
  await page.goto(`/b/${slug}`);
  await expect(page.getByRole('banner').getByRole('status')).toHaveText('Live');
});
