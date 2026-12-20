import {
  getObjectsMap,
  getObjectText,
  MAX_MESSAGE_BYTES,
  MAX_OBJECTS,
  MAX_SNAPSHOT_BYTES,
  MAX_STROKE_POINTS,
  MAX_TEXT_LENGTH,
  SyncCloseCode,
} from '@nook/shared';
import { addNotes, docOfClient, lengthsForSize, newObjects } from '@nook/shared/test-fixtures';
import { afterEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { addNote } from '../test/board';
import { MemoryStore } from '../test/memory-store';
import { connect, serveGateway, settle, type TestServer } from '../test/ws';
import { YClient } from '../test/yclient';
import { createMemoryBus } from './bus';
import { createSyncGateway } from './gateway';
import { updateFrame } from './protocol';

/**
 * ADR-007 limits end to end through the gateway (#24). Enforcement is on the board
 * that results from each update (`applyValidatedUpdate` on the room's live doc), so a
 * limit holds however many small, individually valid updates add up to it. The frame
 * size is checked per message, by ws (`maxPayload`). Every case checks the three
 * sides of a refusal: the sender is closed with a specific code and reason, other
 * clients never receive the change, and the store never holds it.
 */
/**
 * Boards at their limits take seconds of Yjs work alone (5,000 notes sent one at a time,
 * 1 MiB frames); several times that when other test runs share the CPU (#205), so every
 * test gets more than Vitest's 5 s default. The 20 MB ones set their own.
 */
describe('sync gateway limits', { timeout: 30_000 }, () => {
  let servers: TestServer[] = [];
  let clients: YClient[] = [];

  afterEach(async () => {
    for (const client of clients) client.destroy();
    await Promise.all(servers.map((server) => server.close()));
    servers = [];
    clients = [];
  });

  /** A board on a gateway, optionally holding `state` already. */
  async function room(state?: Uint8Array) {
    const store = new MemoryStore();
    const board = store.addBoard('room');
    if (state) await store.append(board.id, [state], 'seed');
    const gateway = createSyncGateway({ bus: createMemoryBus(), store, log: () => undefined });
    const server = await serveGateway(gateway);
    servers.push(server);
    const url = `${server.url}/api/sync/room`;
    const join = async () => {
      const client = new YClient();
      clients.push(client);
      await client.connect(url);
      return client;
    };
    return { store, board, url, join };
  }

  async function refused(client: YClient, reason: string) {
    await expect
      .poll(() => client.closes, { timeout: 3_000 })
      .toEqual([{ code: SyncCloseCode.updateRejected, reason }]);
  }

  /** The close a raw client got, once it comes. */
  function closeOf(client: { closed: Promise<{ code: number; reason: string }> }) {
    let close: { code: number; reason: string } | undefined;
    void client.closed.then((c) => (close = c));
    return () => close;
  }

  /** A stroke map with `count` points, written raw like a client skipping the helpers. */
  function stroke(count: number): Y.Map<unknown> {
    const map = new Y.Map<unknown>();
    const points = new Array<number>(count * 2).fill(3);
    for (const [key, value] of Object.entries({ ...newObjects.stroke, z: 'a0', points })) {
      map.set(key, value);
    }
    return map;
  }

  it(`text: ${MAX_TEXT_LENGTH} characters reach everyone, one more is refused`, async () => {
    const { store, board, join } = await room();
    const [sender, peer] = [await join(), await join()];
    const id = addNote(sender.doc, '');
    const textOf = (doc: Y.Doc) => getObjectText(doc, id)?.length;

    // Raw Y.Text inserts: the editor's helper would cut the text at the limit.
    getObjectText(sender.doc, id)?.insert(0, 'x'.repeat(MAX_TEXT_LENGTH - 1));
    getObjectText(sender.doc, id)?.insert(0, 'x');
    await expect.poll(() => textOf(peer.doc), { timeout: 3_000 }).toBe(MAX_TEXT_LENGTH);
    getObjectText(sender.doc, id)?.insert(0, 'x');

    await refused(sender, 'text-too-long');
    await settle();
    expect(textOf(peer.doc)).toBe(MAX_TEXT_LENGTH);
    expect(textOf(store.docOf(board.id))).toBe(MAX_TEXT_LENGTH);
  });

  it(`stroke points: ${MAX_STROKE_POINTS} reach everyone, one more is refused`, async () => {
    const { store, board, join } = await room();
    const [sender, peer] = [await join(), await join()];

    getObjectsMap(sender.doc).set('full', stroke(MAX_STROKE_POINTS));
    await expect.poll(() => getObjectsMap(peer.doc).has('full'), { timeout: 3_000 }).toBe(true);
    getObjectsMap(sender.doc).set('over', stroke(MAX_STROKE_POINTS + 1));

    await refused(sender, 'too-many-points');
    await settle();
    expect([...getObjectsMap(peer.doc).keys()]).toEqual(['full']);
    expect([...getObjectsMap(store.docOf(board.id)).keys()]).toEqual(['full']);
  });

  it(`objects: small updates from two clients fill the board to ${MAX_OBJECTS}, the next is refused`, async () => {
    const seed = new Y.Doc();
    addNotes(seed, new Array<number>(MAX_OBJECTS - 20).fill(1));
    const { store, board, join } = await room(Y.encodeStateAsUpdate(seed));
    const [a, b] = [await join(), await join()];
    const count = (doc: Y.Doc) => getObjectsMap(doc).size;

    // One note per update, taking turns, each waiting until the other side has it.
    for (let i = 0; i < 20; i++) {
      const [from, to] = i % 2 === 0 ? [a, b] : [b, a];
      addNotes(from.doc, [1]);
      await expect.poll(() => count(to.doc), { timeout: 3_000 }).toBe(MAX_OBJECTS - 19 + i);
    }
    expect(count(store.docOf(board.id))).toBe(MAX_OBJECTS);
    // The raw helper skips the client-side check that would stop this note.
    addNotes(a.doc, [1]);

    await refused(a, 'too-many-objects');
    await settle();
    expect(count(b.doc)).toBe(MAX_OBJECTS);
    expect(count(store.docOf(board.id))).toBe(MAX_OBJECTS);
  });

  /** One client's notes as a single update, in a frame of exactly `bytes` bytes. */
  function frameOf(bytes: number): { frame: Uint8Array; notes: number } {
    const notesFrame = (lengths: number[]) => {
      const doc = docOfClient(7);
      addNotes(doc, lengths);
      return updateFrame(Y.encodeStateAsUpdate(doc));
    };
    const lengths = lengthsForSize(bytes, (l) => notesFrame(l).byteLength);
    return { frame: notesFrame(lengths), notes: lengths.length };
  }

  it(`message: a frame of exactly ${MAX_MESSAGE_BYTES} bytes is stored and relayed`, async () => {
    const { store, board, url, join } = await room();
    const peer = await join();
    const sender = await connect(url);
    const { frame, notes } = frameOf(MAX_MESSAGE_BYTES);
    expect(frame.byteLength).toBe(MAX_MESSAGE_BYTES);

    sender.ws.send(frame);

    await expect.poll(() => getObjectsMap(peer.doc).size, { timeout: 3_000 }).toBe(notes);
    expect(getObjectsMap(store.docOf(board.id)).size).toBe(notes);
    expect(sender.ws.readyState).toBe(sender.ws.OPEN);
  });

  it('message: a frame one byte over is closed with 1009 and goes nowhere', async () => {
    const { store, board, url, join } = await room();
    const peer = await join();
    const sender = await connect(url);
    const { frame } = frameOf(MAX_MESSAGE_BYTES + 1);
    expect(frame.byteLength).toBe(MAX_MESSAGE_BYTES + 1);

    const closed = closeOf(sender);
    sender.ws.send(frame);

    await expect.poll(() => closed()?.code, { timeout: 3_000 }).toBe(SyncCloseCode.tooLarge);
    await settle();
    expect(getObjectsMap(peer.doc).size).toBe(0);
    expect(store.updates.get(board.id)).toEqual([]);
  });

  /**
   * A board one note short of `MAX_SNAPSHOT_BYTES + extra` (client 1's state), and
   * that last note as client 2's update.
   */
  function boardAt(extra: number) {
    const build = (lengths: number[]) => {
      const doc = docOfClient(1);
      addNotes(doc, lengths.slice(0, -1));
      const client = docOfClient(2);
      const state = Y.encodeStateAsUpdate(doc);
      Y.applyUpdate(client, state);
      addNotes(client, lengths.slice(-1));
      const update = Y.encodeStateAsUpdate(client, Y.encodeStateVector(doc));
      return { state, update, bytes: Y.encodeStateAsUpdate(client).byteLength };
    };
    const lengths = lengthsForSize(MAX_SNAPSHOT_BYTES, (l) => build(l).bytes);
    const last = (lengths.at(-1) ?? 0) + extra;
    return build([...lengths.slice(0, -1), last]);
  }

  it('snapshot: an update that makes the board exactly 20 MB is stored and relayed', async () => {
    const { state, update, bytes } = boardAt(0);
    expect(bytes).toBe(MAX_SNAPSHOT_BYTES);
    const { store, board, url, join } = await room(state);
    const peer = await join();
    const before = getObjectsMap(peer.doc).size;
    const sender = await connect(url);

    sender.ws.send(updateFrame(update));

    await expect.poll(() => getObjectsMap(peer.doc).size, { timeout: 10_000 }).toBe(before + 1);
    expect(Y.encodeStateAsUpdate(store.docOf(board.id)).byteLength).toBe(MAX_SNAPSHOT_BYTES);
  }, 60_000);

  it('snapshot: one byte over 20 MB is refused, as is growth through many small updates', async () => {
    const over = boardAt(1);
    expect(over.bytes).toBe(MAX_SNAPSHOT_BYTES + 1);
    const { store, board, url, join } = await room(over.state);
    const peer = await join();
    const before = getObjectsMap(peer.doc).size;
    const sender = await connect(url);

    const closed = closeOf(sender);
    sender.ws.send(updateFrame(over.update));

    await expect
      .poll(closed, { timeout: 10_000 })
      .toEqual({ code: SyncCloseCode.updateRejected, reason: 'board-too-large' });
    // Now small notes, one update each, until the board refuses one.
    const grower = await join();
    let sent = 0;
    while (grower.closes.length === 0) {
      addNotes(grower.doc, [200]);
      sent += 1;
      await grower.until(
        () => grower.closes.length > 0 || getObjectsMap(peer.doc).size === before + sent,
        20_000,
      );
    }
    await refused(grower, 'board-too-large');
    await settle();
    expect(sent).toBeGreaterThan(1);
    expect(getObjectsMap(peer.doc).size).toBe(before + sent - 1);
    const stored = store.docOf(board.id);
    expect(getObjectsMap(stored).size).toBe(before + sent - 1);
    expect(Y.encodeStateAsUpdate(stored).byteLength).toBeLessThanOrEqual(MAX_SNAPSHOT_BYTES);
  }, 60_000);
});
