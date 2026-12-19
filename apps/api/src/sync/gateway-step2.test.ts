import { MAX_MESSAGE_BYTES, MAX_TEXT_LENGTH, SyncCloseCode } from '@nook/shared';
import { addNotes, docOfClient } from '@nook/shared/test-fixtures';
import * as decoding from 'lib0/decoding';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { messageYjsSyncStep2, messageYjsUpdate } from 'y-protocols/sync';
import * as Y from 'yjs';
import { addNote, noteTexts } from '../test/board';
import { MemoryStore } from '../test/memory-store';
import { connect, serveGateway, settle, type TestServer } from '../test/ws';
import { YClient } from '../test/yclient';
import { createMemoryBus } from './bus';
import { createSyncGateway, type GatewayOptions } from './gateway';
import { decodeFrame, syncStep1Frame } from './protocol';

const splitFails = vi.hoisted(() => ({ next: false }));
vi.mock('@nook/shared', async (original) => {
  const shared = await original<typeof import('@nook/shared')>();
  return {
    ...shared,
    splitStateAsUpdate: (...args: Parameters<typeof shared.splitStateAsUpdate>) => {
      if (splitFails.next) throw new Error('splitter bug');
      return shared.splitStateAsUpdate(...args);
    },
  };
});

/** `[message type, sync step]` of a frame the gateway sent (step is -1 for non-sync frames). */
function kindOf(frame: Uint8Array): [number, number] {
  const decoder = decoding.createDecoder(frame);
  const type = decoding.readVarUint(decoder);
  return [type, type === 0 ? decoding.readVarUint(decoder) : -1];
}

const isPiece = (frame: Uint8Array) => kindOf(frame).join() === `0,${messageYjsUpdate}`;
const isStep2 = (frame: Uint8Array) => kindOf(frame).join() === `0,${messageYjsSyncStep2}`;

/**
 * A step 2 over one frame goes in pieces (#152), so a joiner's heartbeat sees frames
 * arrive throughout a long download. Through the real gateway: the pieces bring the
 * joiner to the board, nothing comes between them, and the slow-consumer cap (#24)
 * counts all of them as the step 2 in flight.
 */
describe('gateway: a large sync step 2 in pieces (#152)', () => {
  let servers: TestServer[] = [];
  let clients: YClient[] = [];

  afterEach(async () => {
    for (const client of clients) client.destroy();
    await Promise.all(servers.map((server) => server.close()));
    servers = [];
    clients = [];
    splitFails.next = false;
  });

  /** A gateway on a board holding about `mb` MB of notes. */
  async function bigBoard(mb: number, options: Partial<GatewayOptions> = {}) {
    const store = new MemoryStore();
    const board = store.addBoard('room');
    const seed = docOfClient(1);
    addNotes(seed, new Array<number>(Math.ceil((mb * 1_000_000) / 10_030)).fill(MAX_TEXT_LENGTH));
    await store.append(board.id, [Y.encodeStateAsUpdate(seed)], 'seed');
    const events: Record<string, unknown>[] = [];
    const gateway = createSyncGateway({
      bus: createMemoryBus(),
      store,
      log: (event) => events.push(event),
      ...options,
    });
    const server = await serveGateway(gateway);
    servers.push(server);
    return { seed, events, url: `${server.url}/api/sync/room` };
  }

  async function joined(url: string) {
    const client = new YClient();
    clients.push(client);
    await client.connect(url);
    return client;
  }

  /** The frames from the first piece up to the step 2, inclusive. */
  function answer(frames: Uint8Array[]): Uint8Array[] {
    const first = frames.findIndex((frame) => isPiece(frame) || isStep2(frame));
    const last = frames.findIndex(isStep2);
    return frames.slice(first, last + 1);
  }

  it('brings a joiner to a 3 MB board in frames under 1 MB, the step 2 last', async () => {
    const { seed, url } = await bigBoard(3);
    const raw = await connect(url);

    raw.ws.send(syncStep1Frame(Y.encodeStateVector(new Y.Doc())));
    while (!raw.received.some(isStep2)) await raw.waitFor(raw.received.length + 1);

    const frames = answer(raw.received);
    expect(frames.length).toBeGreaterThanOrEqual(6);
    expect(frames.slice(0, -1).every(isPiece)).toBe(true);
    for (const frame of frames) expect(frame.byteLength).toBeLessThanOrEqual(MAX_MESSAGE_BYTES);
    // The headless client (y-protocols, as the browser) ends with the stored board.
    const joiner = await joined(url);
    expect(noteTexts(joiner.doc)).toEqual(noteTexts(seed));
  });

  it('sends live updates and heartbeat replies after every piece, never between them', async () => {
    const { url } = await bigBoard(3);
    const writer = await joined(url);
    const raw = await connect(url);
    raw.ws.pause();

    raw.ws.send(syncStep1Frame(Y.encodeStateVector(new Y.Doc())));
    // Once the answer is queued (the board loads first), as the 10 s heartbeat comes mid-download.
    await settle(100);
    raw.ws.send(Uint8Array.of(4));
    for (let i = 0; i < 5; i++) addNote(writer.doc, `live ${i}`);
    await settle(200);
    raw.ws.resume();
    const after = () => raw.received.slice(raw.received.findIndex(isStep2) + 1);
    await expect.poll(() => raw.received.some(isStep2), { timeout: 3_000 }).toBe(true);
    await expect.poll(() => after().filter(isPiece).length, { timeout: 3_000 }).toBe(5);

    const frames = answer(raw.received);
    expect(frames.slice(0, -1).every(isPiece)).toBe(true);
    expect(frames.length).toBeGreaterThanOrEqual(6);
    expect(after().some((frame) => kindOf(frame)[0] === 4)).toBe(true);
  });

  it('keeps a slow joiner through all the pieces; the cap behind beyond them, it falls behind and is caught up (#175)', async () => {
    const { events, url } = await bigBoard(3, { maxBufferedBytes: 256 * 1024 });
    const writer = await joined(url);
    const raw = await connect(url);
    let closed: number | undefined;
    void raw.closed.then(({ code }) => (closed = code));
    raw.ws.pause();
    raw.ws.send(syncStep1Frame(Y.encodeStateVector(new Y.Doc())));
    await settle(200);

    // Small frames while the 3 MB answer sits unread: within the cap beyond it.
    for (let i = 0; i < 5; i++) addNote(writer.doc, `small ${i}`);
    await settle(200);
    expect(events.some((e) => e.event === 'ws_behind')).toBe(false);

    // Then more than the cap: it falls behind, and is sent nothing more till it drains.
    writer.doc.transact(() => {
      for (let i = 0; i < 40; i++) addNote(writer.doc, `big ${i}${'x'.repeat(9_000)}`);
    });
    await expect.poll(() => events.some((e) => e.event === 'ws_behind')).toBe(true);
    raw.ws.resume();
    await expect
      .poll(() => events.some((e) => e.event === 'ws_caught_up'), { timeout: 10_000 })
      .toBe(true);
    const doc = new Y.Doc();
    const applied = () => {
      for (const frame of raw.received.splice(0)) {
        const decoded = decodeFrame(frame);
        if (decoded?.type === 'doc-update') Y.applyUpdate(doc, decoded.update);
      }
      return noteTexts(doc).length;
    };
    await expect.poll(applied, { timeout: 5_000 }).toBe(noteTexts(writer.doc).length);
    expect(noteTexts(doc)).toEqual(noteTexts(writer.doc));
    expect(closed).toBeUndefined();
    expect(events.some((e) => e.event === 'ws_slow_consumer')).toBe(false);
  });

  it('closes a joiner that stops reading for good once it is the cap behind beyond the pieces (#175)', async () => {
    const { events, url } = await bigBoard(3, {
      maxBufferedBytes: 256 * 1024,
      behindStallMs: 500,
    });
    const writer = await joined(url);
    const raw = await connect(url);
    raw.ws.pause();
    raw.ws.send(syncStep1Frame(Y.encodeStateVector(new Y.Doc())));
    await settle(200);
    writer.doc.transact(() => {
      for (let i = 0; i < 40; i++) addNote(writer.doc, `big ${i}${'x'.repeat(9_000)}`);
    });

    await expect.poll(() => events.some((e) => e.event === 'ws_behind')).toBe(true);
    await expect
      .poll(() => events.find((e) => e.event === 'ws_slow_consumer')?.reason, { timeout: 5_000 })
      .toBe('stalled');
    raw.ws.resume();
    expect((await raw.closed).code).toBe(SyncCloseCode.slowConsumer);
  });

  it('counts all the pieces as one answer: a second step 1 while they drain is refused', async () => {
    const { url } = await bigBoard(3);
    const raw = await connect(url);
    let closed: number | undefined;
    void raw.closed.then(({ code }) => (closed = code));
    raw.ws.pause();
    const empty = syncStep1Frame(Y.encodeStateVector(new Y.Doc()));

    raw.ws.send(empty);
    await settle(200);
    raw.ws.send(empty);
    await settle(100);
    raw.ws.resume();

    await expect.poll(() => closed, { timeout: 3_000 }).toBe(SyncCloseCode.rateLimited);
  });

  it('sends the board whole, as before, and logs sync_step2_split_fail when the splitter throws', async () => {
    const { seed, events, url } = await bigBoard(2);
    splitFails.next = true;
    const raw = await connect(url);

    raw.ws.send(syncStep1Frame(Y.encodeStateVector(new Y.Doc())));
    await expect.poll(() => raw.received.some(isStep2), { timeout: 3_000 }).toBe(true);

    expect(raw.received.filter(isPiece)).toEqual([]);
    expect(raw.received.find(isStep2)?.byteLength).toBeGreaterThan(MAX_MESSAGE_BYTES);
    expect(events).toContainEqual(
      expect.objectContaining({ event: 'sync_step2_split_fail', error: 'splitter bug' }),
    );
    const joiner = await joined(url);
    expect(noteTexts(joiner.doc)).toEqual(noteTexts(seed));
    expect(joiner.closes).toEqual([]);
  });
});
