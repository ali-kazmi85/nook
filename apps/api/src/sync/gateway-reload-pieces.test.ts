import { MAX_MESSAGE_BYTES, MAX_TEXT_LENGTH } from '@nook/shared';
import { addNotes, docOfClient } from '@nook/shared/test-fixtures';
import { afterEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { noteTexts } from '../test/board';
import { MemoryStore } from '../test/memory-store';
import { connect, serveGateway, type TestServer } from '../test/ws';
import { YClient } from '../test/yclient';
import { createMemoryBus } from './bus';
import { createSyncGateway } from './gateway';
import { decodeFrame, syncStep1Frame } from './protocol';

/** Waits here end as soon as their check passes; the bound leaves room for a busy machine. */
const SETTLED_MS = 10_000;

/**
 * A reload after a rejected update (#141) sends the sockets what it read and the live
 * doc lacked. Over one frame, that goes in pieces under the message limit (#235), as a
 * large step 2 does (#152), so no client's heartbeat waits on a frame of many MB.
 */
describe('gateway: what a reload brought, in pieces (#235)', { timeout: 30_000 }, () => {
  let servers: TestServer[] = [];
  let clients: YClient[] = [];

  afterEach(async () => {
    for (const client of clients) client.destroy();
    await Promise.all(servers.map((server) => server.close()));
    servers = [];
    clients = [];
  });

  async function joined(url: string) {
    const client = new YClient();
    clients.push(client);
    await client.connect(url);
    return client;
  }

  it('sends a missed set over 1 MB in frames under the limit, in order, and every socket converges', async () => {
    const store = new MemoryStore();
    const board = store.addBoard('room');
    const seed = docOfClient(1);
    addNotes(seed, [40]);
    await store.append(board.id, [Y.encodeStateAsUpdate(seed)], 'seed');
    const events: Record<string, unknown>[] = [];
    const server = await serveGateway(
      createSyncGateway({
        bus: createMemoryBus(),
        store,
        log: (event) => events.push(event),
        reloadIntervalMs: 0,
      }),
    );
    servers.push(server);
    const url = `${server.url}/api/sync/room`;
    const a = await joined(url);
    const raw = await connect(url);
    raw.ws.send(syncStep1Frame(Y.encodeStateVector(new Y.Doc())));
    await a.until(() => noteTexts(a.doc).length === 1);
    await expect.poll(() => raw.received.length).toBeGreaterThan(0);

    // Another instance stored about 3 MB this room hasn't seen (its PUBLISH lost).
    const elsewhere = docOfClient(55);
    Y.applyUpdate(elsewhere, Y.encodeStateAsUpdate(seed));
    addNotes(elsewhere, new Array<number>(300).fill(MAX_TEXT_LENGTH));
    const missed = Y.encodeStateAsUpdate(elsewhere, Y.encodeStateVector(seed));
    expect(missed.byteLength).toBeGreaterThan(3 * MAX_MESSAGE_BYTES - 200_000);
    await store.append(board.id, [missed], 'peer');
    const before = raw.received.length;
    const loads = () => events.filter((e) => e.event === 'board_load').length;
    const loaded = loads();

    // A rejected update drops the live doc, and the reload reads the store.
    const rogue = await joined(url);
    rogue.doc.getMap('evil').set('x', 1);
    await rogue.until(() => rogue.closes.length > 0);
    await expect.poll(loads, { timeout: SETTLED_MS }).toBe(loaded + 1);

    const all = noteTexts(store.docOf(board.id));
    expect(all).toHaveLength(301);
    await a.until(() => JSON.stringify(noteTexts(a.doc)) === JSON.stringify(all), SETTLED_MS);
    expect(noteTexts(a.doc)).toEqual(all);
    expect(a.closes).toEqual([]);

    // The raw socket's doc updates since the reload (presence comes too): pieces of at
    // most 1 MB, each of whose structs applies on its own, in the order sent, ending on
    // the stored board. Waited for on a scratch doc, then checked piece by piece.
    const docUpdates = (frames: Uint8Array[]) =>
      frames.flatMap((frame) => {
        const decoded = decodeFrame(frame);
        return decoded?.type === 'doc-update' ? [decoded.update] : [];
      });
    const notesIn = (updates: Uint8Array[]) => {
      const scratch = new Y.Doc();
      for (const update of updates) Y.applyUpdate(scratch, update);
      return noteTexts(scratch);
    };
    // On the contents, not the count: a piece can end between a note and its text.
    await expect
      .poll(() => notesIn(docUpdates(raw.received)), { timeout: SETTLED_MS })
      .toEqual(all);
    const pieces = raw.received.slice(before).filter((f) => decodeFrame(f)?.type === 'doc-update');
    for (const frame of pieces) expect(frame.byteLength).toBeLessThanOrEqual(MAX_MESSAGE_BYTES);
    expect(pieces.length).toBeGreaterThanOrEqual(6);
    const doc = new Y.Doc();
    for (const update of docUpdates(raw.received.slice(0, before))) Y.applyUpdate(doc, update);
    for (const update of docUpdates(pieces)) {
      Y.applyUpdate(doc, update);
      expect(doc.store.pendingStructs).toBeNull();
    }
    expect(noteTexts(doc)).toEqual(all);
    expect(events.some((e) => e.event === 'sync_step2_split_fail')).toBe(false);
  });
});
