import { afterEach, describe, expect, it, vi } from 'vitest';
import { addNote, noteTexts } from '../test/board';
import { busHub } from '../test/buses';
import { MemoryStore } from '../test/memory-store';
import { connect, serveGateway, settle, type TestServer } from '../test/ws';
import { YClient } from '../test/yclient';
import type { BoardState } from '../db/repository';
import { createSyncGateway, WELCOME_INTERVAL_MS, type GatewayOptions } from './gateway';
import { decodeFrame } from './protocol';
import { BUS_SUBSCRIBE_RETRY } from './bus-link';
import { Room } from './room';

const isDocUpdate = (frame: Uint8Array) => decodeFrame(frame)?.type === 'doc-update';
const isAwareness = (frame: Uint8Array) => decodeFrame(frame)?.type === 'awareness';

/** A store whose loads can be held, read before the hold, or made to fail, and whose appends can be held. */
class GatedStore extends MemoryStore {
  private gate: Promise<void> | null = null;
  private open: () => void = () => undefined;
  private appendGate: Promise<void> | null = null;
  private openAppends: () => void = () => undefined;
  failNextLoads = 0;
  /** When each load started. */
  readonly loadTimes: number[] = [];

  holdAppends(): void {
    this.appendGate = new Promise((resolve) => (this.openAppends = resolve));
  }

  releaseAppends(): void {
    this.appendGate = null;
    this.openAppends();
  }

  override async append(boardId: string, updates: readonly Uint8Array[], origin: string) {
    await this.appendGate;
    return super.append(boardId, updates, origin);
  }

  hold(): void {
    this.gate = new Promise((resolve) => (this.open = resolve));
  }

  release(): void {
    this.gate = null;
    this.open();
  }

  override async load(boardId: string): Promise<BoardState> {
    this.loadTimes.push(performance.now());
    // Reads the store first, like a load that has already run its query.
    const state = await super.load(boardId);
    if (this.failNextLoads > 0) {
      this.failNextLoads -= 1;
      throw new Error('store unavailable');
    }
    await this.gate;
    return state;
  }
}

describe('gateway recovering what its bus subscription missed (#90)', () => {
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
      bus: options.bus ?? busHub().view('only'),
      store,
      log: () => undefined,
      aloneProbeMs: 60_000,
      reloadIntervalMs: 0,
      ...options,
    });
    const server = await serveGateway(gateway);
    servers.push(server);
    return { url: `${server.url}/api/sync/room`, server };
  }

  async function joined(url: string) {
    const c = new YClient();
    clients.push(c);
    await c.connect(url);
    return c;
  }

  /** Two instances on one board, each serving a client, in sync. */
  async function pair(store = new GatedStore(), secondOptions: Partial<GatewayOptions> = {}) {
    store.addBoard('room');
    const hub = busHub();
    const events: Record<string, unknown>[] = [];
    const first = await instance(store, { bus: hub.view('first') });
    const second = await instance(store, {
      bus: hub.view('second'),
      log: (event) => events.push(event),
      ...secondOptions,
    });
    const a = await joined(first.url);
    const b = await joined(second.url);
    addNote(a.doc, 'seed');
    await b.until(() => noteTexts(b.doc).includes('seed'));
    return { store, hub, events, first, second, a, b };
  }

  /** Adds a note on `client` and waits until the store has it. */
  async function stored(store: MemoryStore, client: YClient, text: string) {
    const rows = [...store.updates.values()][0] ?? [];
    const before = rows.length;
    addNote(client.doc, text);
    await vi.waitFor(() => expect(rows.length).toBe(before + 1));
  }

  it('reloads from the store what a peer published in the gap, after that peer has left', async () => {
    const { store, hub, events, first, a, b } = await pair();

    // Counted by the PUBLISH but never delivered: the subscriber dropped mid-delivery.
    hub.link('second', { drop: isDocUpdate });
    await stored(store, a, 'missed');
    // The first instance's room closes with its last socket, so no catch-up can come from it.
    await first.server.close();
    hub.link('second', {});
    await settle();
    expect(noteTexts(b.doc)).not.toContain('missed');

    hub.resubscribed('second');

    await b.until(() => noteTexts(b.doc).includes('missed'));
    const resync = events.find((e) => e.event === 'bus_resync');
    expect(resync?.bytes).toBeGreaterThan(0);
  });

  it('relays nothing to its sockets when nothing was missed', async () => {
    const { hub, events, second } = await pair();
    const silent = await connect(second.url);
    await settle();
    const before = silent.received.length;

    hub.resubscribed('second');

    await vi.waitFor(() => expect(events).toContainEqual({ ...resyncEvent(), bytes: 0 }));
    await settle();
    expect(silent.received.length).toBe(before);
  });

  it('asks the peers for their presence again', async () => {
    const { hub, a, b } = await pair();
    hub.link('second', { drop: isAwareness });
    a.awareness.setLocalState({ name: 'Ada' });
    await settle(200);
    hub.link('second', {});
    expect(b.awareness.getStates().get(a.doc.clientID)).toBeUndefined();

    hub.resubscribed('second');

    await b.until(() => b.awareness.getStates().get(a.doc.clientID)?.name === 'Ada');
  });

  it('waits for a load that was in flight during the gap, then reads the store again', async () => {
    const store = new GatedStore();
    store.addBoard('room');
    const hub = busHub();
    const first = await instance(store, { bus: hub.view('first') });
    const second = await instance(store, { bus: hub.view('second') });
    const a = await joined(first.url);
    addNote(a.doc, 'seed');
    await settle();

    store.hold();
    const loads = store.loads;
    const b = new YClient();
    clients.push(b);
    const connecting = b.connect(second.url);
    await vi.waitFor(() => expect(store.loads).toBe(loads + 1));
    // The load has read the store; this update comes after it and its delivery is lost.
    hub.link('second', { drop: isDocUpdate });
    await stored(store, a, 'during load');
    hub.link('second', {});
    hub.resubscribed('second');
    store.release();
    await connecting;

    await b.until(() => noteTexts(b.doc).includes('during load'));
  });

  it('coalesces repeated resubscribes into one queued reload behind the running one', async () => {
    const { store, hub, events } = await pair();
    store.hold();
    const loads = store.loads;

    hub.resubscribed('second');
    await vi.waitFor(() => expect(store.loads).toBe(loads + 1));
    hub.resubscribed('second');
    hub.resubscribed('second');
    hub.resubscribed('second');
    store.release();

    await vi.waitFor(() => expect(events.filter((e) => e.event === 'bus_resync')).toHaveLength(2));
    await settle(100);
    expect(store.loads).toBe(loads + 2);
  });

  it('keeps the sockets open when the reload fails, and retries until it works', async () => {
    const { store, hub, events, first, a, b } = await pair(new GatedStore(), {
      recoverRetryMs: 100,
    });
    hub.link('second', { drop: isDocUpdate });
    await stored(store, a, 'missed');
    await first.server.close();
    hub.link('second', {});
    store.failNextLoads = 2;

    hub.resubscribed('second');

    await b.until(() => noteTexts(b.doc).includes('missed'));
    expect(events.filter((e) => e.event === 'bus_resync_fail')).toHaveLength(2);
    expect(b.closes).toEqual([]);
    addNote(b.doc, 'still syncing');
    await vi.waitFor(() =>
      expect(noteTexts(store.docOf([...store.updates.keys()][0] ?? ''))).toContain('still syncing'),
    );
  });

  it('does not load the board for a room that has no doc and no load in flight', async () => {
    const store = new GatedStore();
    const board = store.addBoard('room');
    const hub = busHub();
    const room = new Room({
      board,
      store,
      bus: hub.view('here'),
      instanceId: 'here',
      log: () => undefined,
      maxBufferedBytes: 1024,
      behindStallMs: 25_000,
      compactAfter: 100,
      compactAfterBytes: 1024 * 1024,
      reloadIntervalMs: 0,
      waitUntil: () => undefined,
      peerReplyTimeoutMs: 100,
      aloneProbeMs: 60_000,
      awarenessPublishMs: 100,
      recoverRetryMs: 5_000,
      maxCatchUpBytes: 1024 * 1024,
      busRetry: BUS_SUBSCRIBE_RETRY,
      welcomeIntervalMs: WELCOME_INTERVAL_MS,
    });
    await room.subscription;

    hub.resubscribed('here');
    await room.drained();
    await settle();

    expect(store.loads).toBe(0);
    await room.close();
  });

  it('spaces the reload at least reloadIntervalMs after the previous load', async () => {
    const { store, hub, events } = await pair(new GatedStore(), { reloadIntervalMs: 300 });
    hub.resubscribed('second');
    await vi.waitFor(() => expect(events.filter((e) => e.event === 'bus_resync')).toHaveLength(1));

    hub.resubscribed('second');
    await vi.waitFor(() => expect(events.filter((e) => e.event === 'bus_resync')).toHaveLength(2));

    const [previous, last] = store.loadTimes.slice(-2);
    expect((last ?? 0) - (previous ?? 0)).toBeGreaterThanOrEqual(295);
  });

  it('reloads only after an append that was in flight has been stored', async () => {
    const { store, hub, events, b } = await pair();
    store.holdAppends();
    addNote(b.doc, 'in flight');
    // Let the update reach the room's queue and wait on its append.
    await settle();
    const loads = store.loads;

    hub.resubscribed('second');
    await settle(100);
    expect(store.loads).toBe(loads);

    store.releaseAppends();
    await vi.waitFor(() =>
      expect(events).toContainEqual(expect.objectContaining({ event: 'bus_resync' })),
    );
    expect(store.loads).toBe(loads + 1);
  });

  it('a new resubscribe replaces a retry that is waiting', async () => {
    const { store, hub, events } = await pair(new GatedStore(), { recoverRetryMs: 300 });
    const loads = store.loads;
    store.failNextLoads = 1;
    hub.resubscribed('second');
    await vi.waitFor(() =>
      expect(events).toContainEqual(expect.objectContaining({ event: 'bus_resync_fail' })),
    );

    hub.resubscribed('second');
    await vi.waitFor(() =>
      expect(events).toContainEqual(expect.objectContaining({ event: 'bus_resync' })),
    );
    await settle(500);

    // The failed load and the replacing one; the old retry never ran.
    expect(store.loads).toBe(loads + 2);
  });

  it('clears a waiting retry when the room closes', async () => {
    const retryMs = 4_321;
    const timeouts = vi.spyOn(globalThis, 'setTimeout');
    const clears = vi.spyOn(globalThis, 'clearTimeout');
    try {
      const { store, hub, events, second } = await pair(new GatedStore(), {
        recoverRetryMs: retryMs,
      });
      store.failNextLoads = 1;
      hub.resubscribed('second');
      await vi.waitFor(() =>
        expect(events).toContainEqual(expect.objectContaining({ event: 'bus_resync_fail' })),
      );
      const index = timeouts.mock.calls.findIndex(([, ms]) => ms === retryMs);
      const retry = timeouts.mock.results[index]?.value as unknown;
      expect(retry).toBeDefined();

      await second.server.close();

      expect(clears).toHaveBeenCalledWith(retry);
    } finally {
      timeouts.mockRestore();
      clears.mockRestore();
    }
  });

  it('shuts down cleanly with a reload in flight or a retry waiting', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      // Closing waits for the reload, like any queued update, then finishes.
      const held = await pair();
      held.store.hold();
      held.hub.resubscribed('second');
      await vi.waitFor(() =>
        expect(held.events).toContainEqual(expect.objectContaining({ event: 'bus_resubscribed' })),
      );
      const closing = held.second.server.close();
      held.store.release();
      await closing;

      // A retry that waits when the room closes never runs.
      const failing = await pair(new GatedStore(), { recoverRetryMs: 300 });
      failing.store.failNextLoads = 1;
      failing.hub.resubscribed('second');
      await vi.waitFor(() =>
        expect(failing.events).toContainEqual(
          expect.objectContaining({ event: 'bus_resync_fail' }),
        ),
      );
      const loads = failing.store.loads;
      await failing.second.server.close();
      await settle(400);
      expect(failing.store.loads).toBe(loads);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

const resyncEvent = () => ({
  event: 'bus_resync',
  board: expect.any(String),
  instance: expect.any(String),
});
