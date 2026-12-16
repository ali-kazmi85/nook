import { randomUUID } from 'node:crypto';
import { createObject, getObjectsMap, SyncMessage } from '@nook/shared';
import { expect, test, type Browser, type Page } from '@playwright/test';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import pg from 'pg';
import * as sync from 'y-protocols/sync';
import * as Y from 'yjs';

/**
 * The gateway's wire protocol through real browsers: each participant is its own
 * browser context with a raw WebSocket to the gateway via the Vite proxy. Yjs runs
 * on the test side; pages only send and record binary frames. The app's own sync
 * provider is covered by realtime.spec.ts.
 */

const databaseUrl = process.env.DATABASE_URL;
const isLocalDb = (url: string | undefined) =>
  !!url && ['localhost', '127.0.0.1'].includes(new URL(url).hostname);

test.skip(
  !isLocalDb(databaseUrl) && !process.env.CI,
  'needs a local, migrated DATABASE_URL (CI provides one)',
);

async function createBoard(): Promise<string> {
  const slug = `e2e-${randomUUID().slice(0, 8)}`;
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    await client.query('INSERT INTO boards (slug, display_name) VALUES ($1, $1)', [slug]);
  } finally {
    await client.end();
  }
  return slug;
}

type E2EWindow = Window & { nook: { ws: WebSocket; frames: number[][] } };

/** Opens a gateway socket from the page (with a query string) and records every frame. */
async function join(browser: Browser, slug: string): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  await page.goto('/');
  await page.evaluate(async (slug) => {
    const url = new URL(`/api/sync/${slug}?client=e2e`, location.href);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';
    const frames: number[][] = [];
    ws.addEventListener('message', (event: MessageEvent<ArrayBuffer>) => {
      frames.push([...new Uint8Array(event.data)]);
    });
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve);
      ws.addEventListener('error', reject);
    });
    Object.assign(window, { nook: { ws, frames } });
  }, slug);
  return page;
}

const send = (page: Page, frame: Uint8Array) =>
  page.evaluate(
    (bytes) => {
      (window as unknown as E2EWindow).nook.ws.send(new Uint8Array(bytes));
    },
    [...frame],
  );

const frames = async (page: Page) =>
  (await page.evaluate(() => (window as unknown as E2EWindow).nook.frames)).map(
    (f) => new Uint8Array(f),
  );

function syncFrame(write: (encoder: encoding.Encoder) => void): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, SyncMessage.sync);
  write(encoder);
  return encoding.toUint8Array(encoder);
}

/** Applies every sync frame a page received to a fresh doc: what a client would see. */
async function docSeenBy(page: Page): Promise<Y.Doc> {
  const doc = new Y.Doc();
  for (const frame of await frames(page)) {
    const decoder = decoding.createDecoder(frame);
    if (decoding.readVarUint(decoder) !== SyncMessage.sync) continue;
    sync.readSyncMessage(decoder, encoding.createEncoder(), doc, 'remote');
  }
  return doc;
}

const notes = async (page: Page) =>
  [...getObjectsMap(await docSeenBy(page)).values()].map((m) => String(m.get('text'))).sort();

function noteUpdate(text: string): Uint8Array {
  const doc = new Y.Doc();
  createObject(doc, {
    type: 'sticky',
    x: 0,
    y: 0,
    w: 200,
    h: 200,
    rotation: 0,
    text,
    color: 'butter',
    fontSize: 16,
  });
  return syncFrame((e) => sync.writeUpdate(e, Y.encodeStateAsUpdate(doc)));
}

const emptyStep1 = syncFrame((e) => sync.writeSyncStep1(e, new Y.Doc()));

test('an edit in one browser reaches the other, and a late joiner gets the stored board', async ({
  browser,
}) => {
  const slug = await createBoard();
  const alice = await join(browser, slug);
  const bob = await join(browser, slug);

  await send(alice, noteUpdate('hello from alice'));
  await expect.poll(() => notes(bob)).toEqual(['hello from alice']);

  await send(bob, noteUpdate('hi from bob'));
  await expect.poll(() => notes(alice)).toEqual(['hi from bob']);

  await Promise.all([alice.context().close(), bob.context().close()]);
  const carol = await join(browser, slug);
  await send(carol, emptyStep1);
  await expect.poll(() => notes(carol)).toEqual(['hello from alice', 'hi from bob']);
  await carol.context().close();
});

test('heartbeats are answered to the sender only', async ({ browser }) => {
  const slug = await createBoard();
  const alice = await join(browser, slug);
  const bob = await join(browser, slug);
  const heartbeat = Uint8Array.of(SyncMessage.heartbeat);
  const isHeartbeat = (f: Uint8Array) => f.length === 1 && f[0] === SyncMessage.heartbeat;

  await send(alice, heartbeat);

  await expect.poll(async () => (await frames(alice)).filter(isHeartbeat).length).toBe(1);
  await send(bob, noteUpdate('marker'));
  await expect.poll(() => notes(alice)).toEqual(['marker']);
  expect((await frames(bob)).filter(isHeartbeat)).toEqual([]);
  await Promise.all([alice.context().close(), bob.context().close()]);
});
