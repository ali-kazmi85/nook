import {
  deleteObjects,
  getObjectsMap,
  getObjectText,
  SyncCloseCode,
  updateObject,
} from '@nook/shared';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { addNote, noteTexts } from '../test/board';
import { busHub, recording, type Published } from '../test/buses';
import { MemoryStore } from '../test/memory-store';
import { connect, serveGateway, settle, type TestServer } from '../test/ws';
import { YClient } from '../test/yclient';
import { createSyncGateway, type GatewayOptions } from './gateway';
import * as Y from 'yjs';
import { MAX_BATCH_BYTES, MAX_BATCH_UPDATES } from './inbox';
import { decodeFrame, updateFrame } from './protocol';

/**
 * A store whose appends can be held, which counts the appends that started, and which
 * can fail every append after the first `failAfter`.
 */
class HeldStore extends MemoryStore {
  private gate: Promise<void> | null = null;
  private open: () => void = () => undefined;
  started = 0;
  failAfter = Infinity;

  hold(): void {
    this.gate = new Promise((resolve) => (this.open = resolve));
  }

  release(): void {
    this.gate = null;
    this.open();
  }

  override async append(boardId: string, updates: readonly Uint8Array[], origin: string) {
    this.started += 1;
    const failing = this.started > this.failAfter;
    await this.gate;
    if (failing) throw new Error('db down');
    return super.append(boardId, updates, origin);
  }
}

const isDocUpdate = (frame: Uint8Array) => decodeFrame(frame)?.type === 'doc-update';

/**
 * How long a wait here gives the gateway to get where the test expects: a few ms alone,
 * but past `vi.waitFor`'s 1 s default and the 2 s bounds this file had while another full
 * test run shared the machine (#205, #250). Each wait ends as soon as its check passes.
 */
const SETTLED_MS = 5_000;
const SETTLED = { timeout: SETTLED_MS };
/** The tests' own timeout, past Vitest's 5 s default, with room for several such waits. */
const ROOM = { timeout: 30_000 };

/** Group commit (#141): updates that queue up behind an append are stored by the next one. */
describe('gateway storing queued updates together (#141)', ROOM, () => {
  let servers: TestServer[] = [];
  let clients: YClient[] = [];

  afterEach(async () => {
    for (const client of clients) client.destroy();
    await Promise.all(servers.map((server) => server.close()));
    servers = [];
    clients = [];
  });

  async function instance(store: MemoryStore, options: Partial<GatewayOptions>) {
    const gateway = createSyncGateway({
      bus: busHub().view('only'),
      store,
      log: () => undefined,
      reloadIntervalMs: 0,
      ...options,
    });
    const server = await serveGateway(gateway);
    servers.push(server);
    return `${server.url}/api/sync/room`;
  }

  async function joined(url: string) {
    const c = new YClient();
    clients.push(c);
    await c.connect(url);
    return c;
  }

  /**
   * Two clients on a first instance and one on a second, synced on a seed note. The
   * first instance's PUBLISHes are recorded, and its events kept.
   */
  async function setup() {
    const store = new HeldStore();
    store.addBoard('room');
    const hub = busHub();
    const published: Published = [];
    const events: Record<string, unknown>[] = [];
    const first = await instance(store, {
      bus: recording(hub.view('first'), published),
      log: (event) => events.push(event),
    });
    const second = await instance(store, { bus: hub.view('second') });
    const a = await joined(first);
    const a2 = await joined(first);
    const b = await joined(second);
    addNote(a.doc, 'seed');
    await b.until(() => noteTexts(b.doc).includes('seed'));
    await a2.until(() => noteTexts(a2.doc).includes('seed'));
    return { store, published, events, first, a, a2, b };
  }

  /** The rows on the board, as note texts in the order they were stored. */
  const rows = (store: MemoryStore) => [...store.updates.values()][0] ?? [];

  /** Holds appends, then adds a note on `client` and waits until its append is in flight. */
  async function inFlight(store: HeldStore, client: YClient, text: string) {
    store.hold();
    const started = store.started;
    addNote(client.doc, text);
    await vi.waitFor(() => expect(store.started).toBe(started + 1), SETTLED);
  }

  it('stores the updates from several sockets that arrived during an append in one append', async () => {
    const { store, a, a2, b } = await setup();
    await inFlight(store, a, 'first');

    for (let i = 0; i < 4; i++) addNote(a.doc, `a${i}`);
    for (let i = 0; i < 3; i++) addNote(a2.doc, `b${i}`);
    await settle();
    expect(store.appends).toEqual([1]);

    store.release();
    const all = ['a0', 'a1', 'a2', 'a3', 'b0', 'b1', 'b2', 'first', 'seed'];
    await b.until(() => noteTexts(b.doc).length === all.length);
    await a.until(() => noteTexts(a.doc).length === all.length);
    await a2.until(() => noteTexts(a2.doc).length === all.length);
    expect(noteTexts(b.doc)).toEqual(all);
    expect(noteTexts(a.doc)).toEqual(all);
    expect(noteTexts(a2.doc)).toEqual(all);
    // The seed, the one in flight, then the other seven together: one row each.
    expect(store.appends).toEqual([1, 1, 7]);
    expect(rows(store)).toHaveLength(9);
  });

  it('publishes and broadcasts nothing before its append resolves, and never echoes the sender', async () => {
    const { store, published, first, a2, b } = await setup();
    const sender = await connect(first);
    const docFrames = () => sender.received.filter(isDocUpdate).length;
    await settle();
    const echoed = docFrames();
    const before = published.filter((type) => type === 'doc-update').length;
    store.hold();

    const writer = new Y.Doc();
    addNote(writer, 'held');
    sender.ws.send(updateFrame(Y.encodeStateAsUpdate(writer)));
    await vi.waitFor(() => expect(store.started).toBeGreaterThan(1), SETTLED);
    await settle(100);

    expect(published.filter((type) => type === 'doc-update').length).toBe(before);
    expect(noteTexts(b.doc)).not.toContain('held');
    expect(noteTexts(a2.doc)).not.toContain('held');

    store.release();
    await b.until(() => noteTexts(b.doc).includes('held'));
    await a2.until(() => noteTexts(a2.doc).includes('held'));
    expect(published.filter((type) => type === 'doc-update').length).toBe(before + 1);
    await settle();
    expect(docFrames()).toBe(echoed);
    sender.ws.close();
  });

  it('closes every socket of a batch whose append fails, publishes none of it and reloads', async () => {
    const { store, published, events, a, a2, b } = await setup();
    // The append in flight goes through; the next one, with both sockets' updates, fails.
    store.failAfter = store.started + 1;
    await inFlight(store, a, 'in flight');
    addNote(a.doc, 'lost-a');
    addNote(a2.doc, 'lost-b');
    await settle();
    const loads = store.loads;

    store.release();
    await a.until(() => a.closes.length > 0, SETTLED_MS);
    await a2.until(() => a2.closes.length > 0, SETTLED_MS);
    expect(a.closes[0]?.code).toBe(SyncCloseCode.persistFailed);
    expect(a2.closes[0]?.code).toBe(SyncCloseCode.persistFailed);
    expect(events.filter((e) => e.event === 'persist_fail')).toHaveLength(1);
    await vi.waitFor(() => expect(store.loads).toBeGreaterThan(loads), SETTLED);
    await b.until(() => noteTexts(b.doc).includes('in flight'));
    await settle();
    // Only the update that was stored went out.
    expect(published.filter((type) => type === 'doc-update')).toHaveLength(2);
    expect(noteTexts(b.doc)).toEqual(['in flight', 'seed']);
    expect(noteTexts(store.docOf([...store.updates.keys()][0] ?? ''))).toEqual([
      'in flight',
      'seed',
    ]);
  });

  it('rejects an invalid update for its socket alone, after storing the ones accepted before it', async () => {
    const { store, events, first, a, a2, b } = await setup();
    const rogue = await joined(first);
    await inFlight(store, a, 'in flight');
    addNote(a2.doc, 'before-bad');
    rogue.doc.getMap('evil').set('x', 1);
    addNote(a.doc, 'after-bad');
    await settle();

    store.release();
    await rogue.until(() => rogue.closes.length > 0);
    expect(rogue.closes[0]?.code).toBe(SyncCloseCode.updateRejected);
    expect(events).toContainEqual(
      expect.objectContaining({ event: 'update_rejected', reason: 'unknown-root' }),
    );
    const all = ['after-bad', 'before-bad', 'in flight', 'seed'];
    await b.until(() => noteTexts(b.doc).length === all.length);
    expect(noteTexts(b.doc)).toEqual(all);
    // 'before-bad' was stored before the doc was reloaded, so the reloaded doc has it.
    expect(store.appends).toEqual([1, 1, 1, 1]);
    const late = await joined(first);
    expect(noteTexts(late.doc)).toEqual(all);
    expect(a.closes).toEqual([]);
    expect(a2.closes).toEqual([]);
  });

  it('relays what a reload after a rejected update read from the store before its PUBLISH arrived', async () => {
    const store = new HeldStore();
    store.addBoard('room');
    const hub = busHub();
    const events: Record<string, unknown>[] = [];
    const first = await instance(store, {
      bus: hub.view('first'),
      log: (event) => events.push(event),
    });
    const second = await instance(store, { bus: hub.view('second') });
    const a = await joined(first);
    const b = await joined(second);
    addNote(a.doc, 'seed');
    await b.until(() => noteTexts(b.doc).includes('seed'));
    const loads = () => events.filter((e) => e.event === 'board_load').length;
    const before = loads();

    // The second instance stores an update, and its PUBLISH reaches the first late.
    hub.link('first', { delayMs: (frame) => (isDocUpdate(frame) ? 300 : 0) });
    addNote(b.doc, 'remote');
    await vi.waitFor(() => expect(rows(store)).toHaveLength(2), SETTLED);
    // Meanwhile a rejected update makes the first instance reload, from that store.
    const rogue = await joined(first);
    rogue.doc.getMap('evil').set('x', 1);
    await rogue.until(() => rogue.closes.length > 0);
    await vi.waitFor(() => expect(loads()).toBe(before + 1), SETTLED);

    await a.until(() => noteTexts(a.doc).includes('remote'), SETTLED_MS);
    expect(noteTexts(a.doc)).toEqual(['remote', 'seed']);
  });

  it('stores and relays a batch whose sockets left, before the room is released', async () => {
    const { store, a, a2, b } = await setup();
    await inFlight(store, a, 'one');
    addNote(a.doc, 'two');
    addNote(a2.doc, 'three');
    await settle();
    await a.disconnect();
    await a2.disconnect();
    await settle();

    store.release();
    const all = ['one', 'seed', 'three', 'two'];
    await b.until(() => noteTexts(b.doc).length === all.length, SETTLED_MS);
    expect(noteTexts(b.doc)).toEqual(all);
    expect(store.appends).toEqual([1, 1, 2]);
    expect(noteTexts(store.docOf([...store.updates.keys()][0] ?? ''))).toEqual(all);
  });

  /**
   * One first-instance gateway on a held store with one board, a client on a second
   * instance, and a raw socket on the first. `updates` are a writer's separate updates.
   */
  async function overflow(
    updates: Uint8Array[],
    store = new HeldStore(),
    log: GatewayOptions['log'] = () => undefined,
  ) {
    store.addBoard('room');
    const hub = busHub();
    const gateway = createSyncGateway({ bus: hub.view('first'), store, log, reloadIntervalMs: 0 });
    const server = await serveGateway(gateway);
    const second = await instance(store, { bus: hub.view('second') });
    const b = await joined(second);
    const raw = await connect(`${server.url}/api/sync/room`);
    store.hold();
    raw.ws.send(updateFrame(updates[0] as Uint8Array));
    await vi.waitFor(() => expect(store.started).toBe(1), SETTLED);
    for (const update of updates.slice(1)) raw.ws.send(updateFrame(update));
    await vi.waitFor(() => expect(raw.ws.bufferedAmount).toBe(0), SETTLED);
    await settle(100);
    return { store, server, raw, b };
  }

  /** `count` updates from one writer, each creating one note with `textLength` characters. */
  function writerUpdates(count: number, textLength = 1): Uint8Array[] {
    const writer = new Y.Doc();
    const updates: Uint8Array[] = [];
    writer.on('update', (update: Uint8Array) => updates.push(update));
    for (let i = 0; i < count; i++) addNote(writer, `${i}`.padEnd(textLength, '.'));
    return updates;
  }

  const total = (store: MemoryStore) => store.appends.reduce((sum, n) => sum + n, 0);

  it('stores every batch of an inbox over the count limit before releasing the room', async () => {
    const { store, raw, b } = await overflow(writerUpdates(MAX_BATCH_UPDATES + 44));
    raw.ws.close();
    await raw.closed;
    await settle();

    store.release();
    await b.until(() => noteTexts(b.doc).length === MAX_BATCH_UPDATES + 44, SETTLED_MS);
    expect(store.appends).toEqual([1, MAX_BATCH_UPDATES, 43]);
    expect(rows(store)).toHaveLength(MAX_BATCH_UPDATES + 44);
  });

  it('stores every batch of an inbox over the count limit when the gateway closes', async () => {
    const { store, server } = await overflow(writerUpdates(MAX_BATCH_UPDATES + 44));
    const closing = server.close();
    await settle();

    store.release();
    await closing;
    expect(store.appends).toEqual([1, MAX_BATCH_UPDATES, 43]);
    expect(total(store)).toBe(MAX_BATCH_UPDATES + 44);
  });

  /**
   * A log sink that throws on every report about the second batch (the first full one,
   * taken with updates left behind): its doc_updates, then the update_fail about them.
   */
  const failingReports =
    (store: MemoryStore): GatewayOptions['log'] =>
    (event) => {
      const report = event.event === 'doc_update' || event.event === 'update_fail';
      if (report && store.appends.length === 2) throw new Error('log sink broke');
    };

  it('keeps draining an inbox over the limits when a log sink throws on every report of a batch', async () => {
    const store = new HeldStore();
    const updates = writerUpdates(MAX_BATCH_UPDATES + 44);
    const { raw, b } = await overflow(updates, store, failingReports(store));

    store.release();
    // The failed report closes the sender; the room is released once the inbox drained.
    await raw.closed;
    await b.until(() => noteTexts(b.doc).length === MAX_BATCH_UPDATES + 44, SETTLED_MS);
    expect(store.appends).toEqual([1, MAX_BATCH_UPDATES, 43]);
  });

  it('a closing gateway waits for the updates a failed report left in the inbox', async () => {
    const store = new HeldStore();
    const updates = writerUpdates(MAX_BATCH_UPDATES + 44);
    const { server } = await overflow(updates, store, failingReports(store));
    const closing = server.close();
    await settle();

    store.release();
    await closing;
    expect(store.appends).toEqual([1, MAX_BATCH_UPDATES, 43]);
  });

  it('stores updates over the byte limit from two sockets in batches of their own', async () => {
    // Each update holds ~600 KB of note text, so two don't fit one batch.
    const notes = 60;
    const big = () => {
      const writer = new Y.Doc();
      writer.transact(() => {
        for (let i = 0; i < notes; i++) addNote(writer, 'x'.repeat(10_000));
      });
      return Y.encodeStateAsUpdate(writer);
    };
    const [one, two] = [big(), big()];
    expect(one.byteLength).toBeGreaterThan(MAX_BATCH_BYTES / 2);
    const { store, server, raw, b } = await overflow([writerUpdates(1)[0] as Uint8Array, one]);
    const other = await connect(`${server.url}/api/sync/room`);
    other.ws.send(updateFrame(two));
    await vi.waitFor(() => expect(other.ws.bufferedAmount).toBe(0), SETTLED);
    await settle(100);
    raw.ws.close();
    other.ws.close();
    await Promise.all([raw.closed, other.closed]);

    store.release();
    await b.until(() => noteTexts(b.doc).length === 1 + 2 * notes, SETTLED_MS);
    expect(store.appends).toEqual([1, 1, 1]);
  });

  /**
   * One update in flight, then `before-bad` and a rejected update in one batch, so
   * `before-bad` is flushed before the reload. Reports in `failing` throw while the
   * batch is handled: the flush's doc_update, and the update_fail about it.
   */
  async function flushWithFailingLog(failing: string[]) {
    const store = new HeldStore();
    const board = store.addBoard('room');
    const seen = new Map<string, number>();
    let throwing = false;
    const url = await instance(store, {
      log: (event) => {
        const name = String(event.event);
        seen.set(name, (seen.get(name) ?? 0) + 1);
        // The flush's doc_update is the second while throwing; the first is the one in flight.
        const nth = name === 'doc_update' ? 2 : 1;
        if (throwing && failing.includes(name) && seen.get(name) === nth) {
          throw new Error('log sink broke');
        }
      },
    });
    const a = await joined(url);
    const b = await joined(url);
    const rogue = await joined(url);
    addNote(a.doc, 'seed');
    await b.until(() => noteTexts(b.doc).includes('seed'));
    await inFlight(store, a, 'in flight');
    addNote(a.doc, 'before-bad');
    await settle();
    rogue.doc.getMap('evil').set('x', 1);
    await settle();
    seen.clear();
    throwing = true;

    store.release();
    await rogue.until(() => rogue.closes.length > 0, SETTLED_MS);
    await vi.waitFor(() => expect(seen.get('doc_update')).toBeGreaterThan(1), SETTLED);
    await settle();
    throwing = false;
    addNote(b.doc, 'later');
    await vi.waitFor(() => expect(noteTexts(store.docOf(board.id))).toContain('later'), {
      timeout: SETTLED_MS,
    });
    expect(noteTexts(store.docOf(board.id))).toEqual(['before-bad', 'in flight', 'later', 'seed']);
    expect(b.closes).toEqual([]);
    return { a };
  }

  it('closes the sender whose stored update a log sink failed to report, and keeps storing', async () => {
    const { a } = await flushWithFailingLog(['doc_update']);
    await a.until(() => a.closes.length > 0, SETTLED_MS);
    expect(a.closes[0]?.code).toBe(SyncCloseCode.persistFailed);
  });

  /**
   * A batch of a valid update from `a2` and a bad one from a raw socket, behind an
   * append in flight, while the log sink throws on `failing`. With `failAppend`, the
   * append of `a2`'s update fails too. After `a2` reconnects, its update must be stored.
   */
  async function acceptedThenThrow(bad: Uint8Array, failing: string, { failAppend = false } = {}) {
    const store = new HeldStore();
    const board = store.addBoard('room');
    let throwing = false;
    const url = await instance(store, {
      log: (event) => {
        if (throwing && event.event === failing) throw new Error('log sink broke');
      },
    });
    const a = await joined(url);
    const a2 = await joined(url);
    const raw = await connect(url);
    addNote(a.doc, 'seed');
    await a2.until(() => noteTexts(a2.doc).includes('seed'));
    await inFlight(store, a, 'in flight');
    addNote(a2.doc, 'accepted');
    await settle();
    raw.ws.send(updateFrame(bad));
    await settle();
    throwing = true;
    // The append in flight goes through; the next one, of `a2`'s update, fails.
    if (failAppend) store.failAfter = store.started;

    store.release();
    await a2.until(() => a2.closes.length > 0, SETTLED_MS);
    expect(a2.closes[0]?.code).toBe(SyncCloseCode.persistFailed);
    throwing = false;
    store.failAfter = Infinity;
    await a2.connect(url);
    await vi.waitFor(() => expect(noteTexts(store.docOf(board.id))).toContain('accepted'), {
      timeout: SETTLED_MS,
    });
    expect(noteTexts(store.docOf(board.id))).toEqual(['accepted', 'in flight', 'seed']);
    raw.ws.close();
  }

  it('stores an accepted update after a log sink throws on a later malformed one in its batch', async () => {
    await acceptedThenThrow(new Uint8Array([0xff, 0xff, 0xff]), 'update_rejected');
  });

  it('stores an accepted update after a log sink throws on a later re-sync in its batch', async () => {
    const writer = new Y.Doc();
    const updates: Uint8Array[] = [];
    writer.on('update', (update: Uint8Array) => updates.push(update));
    addNote(writer, 'skipped');
    addNote(writer, 'after a gap');
    await acceptedThenThrow(updates[1] as Uint8Array, 'update_resync');
  });

  it('closes the sender of an unstored flush when a log sink throws on persist_fail (#222)', async () => {
    const rogue = new Y.Doc();
    rogue.getMap('evil').set('x', 1);
    await acceptedThenThrow(Y.encodeStateAsUpdate(rogue), 'persist_fail', { failAppend: true });
  });

  it('keeps storing when a log sink fails both reports of a flush before a reload', async () => {
    await flushWithFailingLog(['doc_update', 'update_fail']);
  });
});

/** mulberry32: a small seeded generator, so a failing seed replays. */
function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** Everything on a board, as plain values. */
function contentOf(doc: Y.Doc) {
  return Object.fromEntries(
    [...getObjectsMap(doc).entries()].map(([id, map]) => [
      id,
      { ...map.toJSON(), text: getObjectText(doc, id)?.toString() },
    ]),
  );
}

/**
 * Input space of the batching (#141): random edits from 1–3 writers on one instance
 * and one on another, in any order, while appends are held and released at random
 * points, with offline edits and rejected updates mixed in.
 */
describe('gateway batching under random edits (#141)', ROOM, () => {
  const SEEDS = 60;
  let batched = 0;
  let full = 0;

  afterAll(() => {
    // The generator really exercised batches, not only single appends, and inboxes
    // over the count limit.
    expect(batched).toBeGreaterThan(SEEDS / 2);
    expect(full).toBeGreaterThanOrEqual(3);
  });

  it.each(Array.from({ length: SEEDS }, (_, seed) => seed))(
    'seed %i converges',
    async (seed) => {
      const random = mulberry32(seed + 1);
      const pick = <T>(xs: readonly T[]): T => xs[Math.floor(random() * xs.length)] as T;
      const store = new HeldStore();
      const board = store.addBoard('room');
      const hub = busHub();
      const servers: TestServer[] = [];
      const clients: YClient[] = [];
      const serve = async (name: string) => {
        const server = await serveGateway(
          createSyncGateway({
            bus: hub.view(name),
            store,
            log: () => undefined,
            reloadIntervalMs: 0,
          }),
        );
        servers.push(server);
        return `${server.url}/api/sync/room`;
      };
      const join = async (url: string) => {
        const c = new YClient();
        clients.push(c);
        await c.connect(url);
        return c;
      };
      try {
        const [first, second] = [await serve('first'), await serve('second')];
        const writers = [first, first, first].slice(0, 1 + Math.floor(random() * 3));
        const local = await Promise.all(writers.map(join));
        const remote = await join(second);
        const editors = [...local, remote];
        const held = { now: false };
        const rogues: YClient[] = [];
        let burst = false;

        for (let step = 0; step < 25; step++) {
          const roll = random();
          const editor = pick(editors);
          const ids = [...getObjectsMap(editor.doc).keys()];
          if (roll < 0.1) {
            if (held.now) store.release();
            else store.hold();
            held.now = !held.now;
          } else if (roll < 0.13 && !burst && editor.ws) {
            // More updates than one batch takes arrive while an append is held (once per
            // seed: the socket's message budget allows one such burst).
            burst = true;
            if (!held.now) {
              store.hold();
              held.now = true;
              // Usually goes in flight; a burst behind a busy queue piles up all the same.
              addNote(editor.doc, `held-${step}`);
              await settle(20);
            }
            for (let i = 1 + MAX_BATCH_UPDATES + Math.floor(random() * 20); i > 0; i--) {
              addNote(editor.doc, `burst-${step}-${i}`);
            }
          } else if (roll < 0.15) {
            // A rogue client's update fails validation; it alone is closed.
            const rogue = await join(first);
            rogue.doc.getMap('evil').set('x', step);
            rogues.push(rogue);
          } else if (roll < 0.2 && editor.ws) {
            // Offline edits, sent on reconnect.
            await editor.disconnect();
            addNote(editor.doc, `offline-${step}`);
            if (ids[0]) updateObject(editor.doc, ids[0], { x: step });
            if (held.now) {
              store.release();
              held.now = false;
            }
            await editor.connect(editor === remote ? second : first);
          } else if (roll < 0.45 || ids.length === 0) {
            addNote(editor.doc, `n-${seed}-${step}`, step);
          } else if (roll < 0.7) {
            const id = pick(ids);
            for (let i = 1 + Math.floor(random() * 4); i > 0; i--) {
              updateObject(editor.doc, id, { x: Math.floor(random() * 500), color: 'sage' });
            }
          } else if (roll < 0.85) {
            const text = getObjectText(editor.doc, pick(ids));
            if (text && text.length > 0 && random() < 0.5) text.delete(0, 1);
            text?.insert(0, String(step));
          } else {
            deleteObjects(editor.doc, [pick(ids)]);
          }
          if (random() < 0.3) await settle(random() * 10);
        }
        if (held.now) store.release();

        const expected = () => contentOf(store.docOf(board.id));
        await vi.waitFor(() => {
          for (const editor of editors) expect(contentOf(editor.doc)).toEqual(expected());
        }, SETTLED);
        for (const rogue of rogues) {
          await rogue.until(() => rogue.closes.length > 0);
          expect(rogue.closes[0]?.code).toBe(SyncCloseCode.updateRejected);
        }
        const late = await join(first);
        expect(contentOf(late.doc)).toEqual(expected());
        // Only the closes the test made itself (offline edits): none from the server.
        for (const editor of editors) {
          expect(editor.closes.filter(({ code }) => code !== 1005)).toEqual([]);
        }
        expect(store.appends.reduce((sum, n) => sum + n, 0)).toBe(
          store.updates.get(board.id)?.length,
        );
        if (store.appends.some((n) => n > 1)) batched += 1;
        if (store.appends.includes(MAX_BATCH_UPDATES)) full += 1;
      } finally {
        for (const c of clients) c.destroy();
        await Promise.all(servers.map((server) => server.close()));
      }
    },
    ROOM.timeout,
  );
});
