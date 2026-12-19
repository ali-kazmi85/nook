import { SyncCloseCode } from '@nook/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CorruptSnapshotError } from '../db/merge';
import type { BoardState, CompactResult } from '../db/repository';
import { addNote, noteTexts } from '../test/board';
import { busHub } from '../test/buses';
import { MemoryStore } from '../test/memory-store';
import { connect, serveGateway, settle, type TestServer } from '../test/ws';
import { YClient } from '../test/yclient';
import { createSyncGateway, type GatewayOptions } from './gateway';
import * as Y from 'yjs';

/**
 * A store whose snapshot is corrupt (#143): the next loads either come back rebuilt
 * from the previous generation, or fail with nothing to rebuild from; compactions can
 * report a rebuild or fail the same way.
 */
class CorruptSnapshotStore extends MemoryStore {
  /** What the next loads find: a snapshot rebuilt from this seq, or an unrecoverable one. */
  loadsFind: { rebuilt: number } | { unrecoverable: number } | null = null;
  compactionsFind: { rebuilt: number } | { unrecoverable: number } | null = null;

  override async load(boardId: string): Promise<BoardState> {
    const state = await super.load(boardId);
    const found = this.loadsFind;
    if (found && 'unrecoverable' in found) throw new CorruptSnapshotError(found.unrecoverable);
    return { ...state, corruptSnapshot: found ? found.rebuilt : null };
  }

  override async compact(boardId: string): Promise<CompactResult> {
    const found = this.compactionsFind;
    if (found && 'unrecoverable' in found) {
      this.compactions += 1;
      throw new CorruptSnapshotError(found.unrecoverable);
    }
    const result = await super.compact(boardId);
    // A compaction rewrites the snapshot, so later loads find it fine.
    this.loadsFind = null;
    return { ...result, corruptSnapshot: found ? found.rebuilt : null };
  }
}

const snapshotEvents = (events: Record<string, unknown>[]) =>
  events.filter((e) => e.event === 'snapshot_corrupt');

describe('gateway on a board whose snapshot is corrupt (#143)', () => {
  let servers: TestServer[] = [];
  let clients: YClient[] = [];

  afterEach(async () => {
    for (const client of clients) client.destroy();
    await Promise.all(servers.map((server) => server.close()));
    servers = [];
    clients = [];
  });

  async function instance(store: MemoryStore, options: Partial<GatewayOptions> = {}) {
    const events: Record<string, unknown>[] = [];
    const background: Promise<unknown>[] = [];
    const gateway = createSyncGateway({
      bus: busHub().view('only'),
      store,
      log: (event) => events.push(event),
      waitUntil: (p) => void background.push(p),
      reloadIntervalMs: 0,
      ...options,
    });
    const server = await serveGateway(gateway);
    servers.push(server);
    return { url: `${server.url}/api/sync/room`, events, background, server };
  }

  async function joined(url: string) {
    const c = new YClient();
    clients.push(c);
    await c.connect(url);
    return c;
  }

  /** A board with two notes stored, whose next load finds `found`. */
  async function seeded(found: CorruptSnapshotStore['loadsFind']) {
    const store = new CorruptSnapshotStore();
    const board = store.addBoard('room');
    const writer = new Y.Doc();
    for (const text of ['kept', 'also kept']) addNote(writer, text);
    await store.append(board.id, [Y.encodeStateAsUpdate(writer)], 'seed');
    store.loadsFind = found;
    return { store, board };
  }

  it('serves a rebuilt board to every client, logs snapshot_corrupt and compacts it', async () => {
    const { store, board } = await seeded({ rebuilt: 40 });
    store.compactionsFind = { rebuilt: 40 };
    const { url, events, background } = await instance(store);

    const [a, b] = [await joined(url), await joined(url)];

    expect(noteTexts(a.doc)).toEqual(['also kept', 'kept']);
    expect(noteTexts(b.doc)).toEqual(['also kept', 'kept']);
    expect(snapshotEvents(events)[0]).toEqual(
      expect.objectContaining({
        event: 'snapshot_corrupt',
        board: board.id,
        upto_seq: 40,
        recovered: true,
      }),
    );
    // The load started a compaction straight away, which rewrote the snapshot.
    await vi.waitFor(() => expect(background).toHaveLength(1));
    await Promise.all(background);
    expect(store.compactions).toBe(1);
    expect(store.loadsFind).toBeNull();
    // It reports the rebuild it did as well.
    expect(snapshotEvents(events)).toHaveLength(2);

    // Edits and a reconnect still work, on the same room and on a fresh one.
    addNote(a.doc, 'after');
    await b.until(() => noteTexts(b.doc).includes('after'));
    await a.disconnect();
    const again = await joined(url);
    expect(noteTexts(again.doc)).toEqual(['after', 'also kept', 'kept']);
    expect(snapshotEvents(events)).toHaveLength(2);
    expect(JSON.stringify(events)).not.toMatch(/also kept/);
  });

  it('fails the load closed when the snapshot cannot be rebuilt, and logs it', async () => {
    const { store, board } = await seeded({ unrecoverable: 55 });
    const { url, events, background } = await instance(store);

    const raw = await connect(url);
    const { code } = await raw.closed;

    expect(code).toBe(SyncCloseCode.loadFailed);
    expect(snapshotEvents(events)).toEqual([
      expect.objectContaining({ board: board.id, upto_seq: 55, recovered: false }),
    ]);
    expect(events).toContainEqual(
      expect.objectContaining({ event: 'board_load_fail', error_code: 'CorruptSnapshotError' }),
    );
    // No compaction: there is nothing to rebuild the snapshot from.
    expect(background).toEqual([]);
    expect(store.compactions).toBe(0);
    expect(store.updates.get(board.id)).toHaveLength(1);
  });

  it('logs what a threshold compaction found: a rebuilt snapshot, or one it could not rebuild', async () => {
    for (const found of [{ rebuilt: 12 }, { unrecoverable: 13 }]) {
      const { store } = await seeded(null);
      store.compactionsFind = found;
      const { url, events, background } = await instance(store, { compactAfter: 3 });
      const a = await joined(url);

      addNote(a.doc, 'one');
      addNote(a.doc, 'two');
      await vi.waitFor(() => expect(background).toHaveLength(1));
      await Promise.all(background);

      const recovered = 'rebuilt' in found;
      expect(snapshotEvents(events)).toEqual([
        expect.objectContaining({
          upto_seq: recovered ? 12 : 13,
          recovered,
        }),
      ]);
      expect(events.some((e) => e.event === 'compact_fail')).toBe(!recovered);
      expect(events.some((e) => e.event === 'compact')).toBe(recovered);
    }
  });

  it('logs and compacts a rebuilt snapshot found by a reload after a resubscribe (#90)', async () => {
    const { store } = await seeded(null);
    const hub = busHub();
    const { url, events, background } = await instance(store, { bus: hub.view('second') });
    await joined(url);
    await settle();

    store.loadsFind = { rebuilt: 21 };
    hub.resubscribed('second');
    await vi.waitFor(() =>
      expect(events).toContainEqual(expect.objectContaining({ event: 'bus_resync' })),
    );
    expect(snapshotEvents(events)).toEqual([
      expect.objectContaining({ upto_seq: 21, recovered: true }),
    ]);
    await vi.waitFor(() => expect(background).toHaveLength(1));
    await Promise.all(background);
    expect(store.compactions).toBe(1);

    store.loadsFind = { unrecoverable: 22 };
    hub.resubscribed('second');
    await vi.waitFor(() =>
      expect(events).toContainEqual(expect.objectContaining({ event: 'bus_resync_fail' })),
    );
    expect(snapshotEvents(events).at(-1)).toMatchObject({ upto_seq: 22, recovered: false });
  });
});
