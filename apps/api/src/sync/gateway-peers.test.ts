import { afterEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { MAX_MESSAGE_BYTES } from '@nook/shared';
import { addNote, noteTexts } from '../test/board';
import { MemoryStore } from '../test/memory-store';
import { connect, serveGateway, settle, type TestServer } from '../test/ws';
import { YClient } from '../test/yclient';
import { busHub, laggingBus, recording, type Published } from '../test/buses';
import { createMemoryBus, encodeBusMessage, type Bus } from './bus';
import {
  createSyncGateway,
  MAX_CATCH_UP_BYTES,
  WELCOME_INTERVAL_MS,
  type GatewayOptions,
} from './gateway';
import { decodeControlFrame, RELOAD_FRAME, welcomeFrame } from './peers';
import { awarenessFrame, decodeFrame, encodeAwarenessEntries, updateFrame } from './protocol';
import { BUS_SUBSCRIBE_RETRY } from './bus-link';
import { boardChannel, Room } from './room';

const quiet = () => undefined;

/** A presence frame from another instance, as it arrives over the bus. */
const remotePresence = () =>
  awarenessFrame(encodeAwarenessEntries([{ clientId: 77, clock: 1, json: '{"name":"Remote"}' }]));

describe('gateway with no other instance on the board (#36)', () => {
  let servers: TestServer[] = [];
  let clients: YClient[] = [];

  afterEach(async () => {
    for (const client of clients) client.destroy();
    await Promise.all(servers.map((server) => server.close()));
    servers = [];
    clients = [];
  });

  async function instance(store: MemoryStore, options: Partial<GatewayOptions>) {
    const gateway = createSyncGateway({ bus: createMemoryBus(), store, log: quiet, ...options });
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

  function board() {
    const store = new MemoryStore();
    store.addBoard('room');
    return store;
  }

  it('skips PUBLISH for edits and presence while it is the only instance', async () => {
    const published: Published = [];
    const events: Record<string, unknown>[] = [];
    const url = await instance(board(), {
      bus: recording(createMemoryBus(), published),
      log: (event) => events.push(event),
    });
    const [a, b] = [await joined(url), await joined(url)];

    addNote(a.doc, 'local only');
    a.awareness.setLocalState({ name: 'Ada' });

    await b.until(() => noteTexts(b.doc).includes('local only'));
    await b.until(() => b.awareness.getStates().get(a.doc.clientID)?.name === 'Ada');
    await settle();
    expect(published).toEqual(['hello']);
    expect(events).toContainEqual(
      expect.objectContaining({ event: 'bus_alone', alone: true, receivers: 1 }),
    );
  });

  it('still publishes one probe per interval while alone', async () => {
    const published: Published = [];
    const url = await instance(board(), {
      bus: recording(createMemoryBus(), published),
      aloneProbeMs: 0,
    });
    const a = await joined(url);

    addNote(a.doc, 'probe');

    await a.until(() => published.includes('doc-update'));
  });

  it('resumes when another instance joins: the newcomer gets the skipped edits and presence', async () => {
    const store = board();
    const bus = createMemoryBus();
    const firstPublished: Published = [];
    const first = await instance(store, { bus: recording(bus, firstPublished) });
    const second = await instance(store, { bus });
    const a = await joined(first);
    addNote(a.doc, 'while alone');
    a.awareness.setLocalState({ name: 'Ada' });
    await settle();
    expect(firstPublished).toEqual(['hello']);

    const b = await joined(second);

    await b.until(() => noteTexts(b.doc).includes('while alone'));
    await b.until(() => b.awareness.getStates().get(a.doc.clientID)?.name === 'Ada');
    addNote(a.doc, 'from first');
    addNote(b.doc, 'from second');
    await b.until(() => noteTexts(b.doc).includes('from first'));
    await a.until(() => noteTexts(a.doc).includes('from second'));
    expect(firstPublished).toContain('doc-update');
  });

  it('goes back to skipping once the other instance has left', async () => {
    const store = board();
    const bus = createMemoryBus();
    const firstPublished: Published = [];
    const first = await instance(store, { bus: recording(bus, firstPublished) });
    const second = await instance(store, { bus });
    const a = await joined(first);
    const b = await joined(second);
    addNote(a.doc, 'shared');
    await b.until(() => noteTexts(b.doc).includes('shared'));

    await b.disconnect();
    await settle();
    // The first PUBLISH after the peer left finds no one; later ones are skipped.
    addNote(a.doc, 'one');
    await settle();
    const before = firstPublished.length;
    addNote(a.doc, 'two');
    a.awareness.setLocalState({ name: 'Ada' });
    await settle();

    expect(firstPublished.length).toBe(before);
  });

  it('loads only after the lone instance has answered, so an edit it skipped is not lost', async () => {
    const store = board();
    const bus = laggingBus({ deliverMs: 150 });
    const first = await instance(store, { bus });
    const second = await instance(store, { bus });
    const a = await joined(first);
    await settle(200);

    // The second instance has announced itself, but the first hasn't heard yet.
    const late = joined(second);
    await settle(30);
    addNote(a.doc, 'in the gap');
    const b = await late;

    await b.until(() => noteTexts(b.doc).includes('in the gap'));
  });

  it('publishes again as soon as it hears a hello, before its welcome PUBLISH returns', async () => {
    const store = board();
    const isWelcome = (frame: Uint8Array) => decodeControlFrame(frame)?.type === 'welcome';
    const bus = laggingBus({ replyMs: (frame) => (isWelcome(frame) ? 300 : 0) });
    const first = await instance(store, { bus });
    const second = await instance(store, { bus });
    const a = await joined(first);
    await settle(200);

    // A silent socket: no presence of its own that would tell the first instance anything.
    // The second instance got its welcome and loaded; the first awaits the welcome's reply.
    const silent = await connect(second);
    addNote(a.doc, 'right after the welcome');

    await vi.waitFor(() =>
      expect(silent.received.some((f) => decodeFrame(f)?.type === 'doc-update')).toBe(true),
    );
  });

  describe('catching up a peer that loaded before what a lone instance skipped', () => {
    const isHello = (frame: Uint8Array) => decodeControlFrame(frame)?.type === 'hello';

    it('when the lone instance was deaf to the hello, at its next probe', async () => {
      const store = board();
      const hub = busHub();
      const first = await instance(store, { bus: hub.view('first'), aloneProbeMs: 1_000 });
      const second = await instance(store, { bus: hub.view('second'), aloneProbeMs: 1_000 });
      const a = await joined(first);

      // The first instance's subscriber reconnects: the hello neither counts nor reaches it.
      hub.link('first', { deaf: true });
      const b = await joined(second);
      hub.link('first', {});
      addNote(a.doc, 'skipped');
      a.awareness.setLocalState({ name: 'Ada' });
      await settle(1_100);
      addNote(a.doc, 'probe');

      await b.until(() => noteTexts(b.doc).includes('probe'));
      await b.until(() => noteTexts(b.doc).includes('skipped'));
      await b.until(() => b.awareness.getStates().get(a.doc.clientID)?.name === 'Ada');
    });

    it('when the hello never arrives: the newcomer loads after the reply timeout', async () => {
      const store = board();
      const hub = busHub();
      hub.link('first', { drop: isHello });
      const first = await instance(store, { bus: hub.view('first'), aloneProbeMs: 1_000 });
      const second = await instance(store, {
        bus: hub.view('second'),
        aloneProbeMs: 1_000,
        peerReplyTimeoutMs: 150,
      });
      const a = await joined(first);

      // Silent: no presence that would tell the first instance about the second.
      const started = performance.now();
      await connect(second);
      expect(performance.now() - started).toBeGreaterThanOrEqual(140);
      addNote(a.doc, 'skipped');
      await settle(1_100);
      addNote(a.doc, 'probe');

      // A client joining now syncs from the second instance's live doc.
      const late = await joined(second);
      await late.until(() => noteTexts(late.doc).includes('probe'));
      await late.until(() => noteTexts(late.doc).includes('skipped'));
    });

    it('when the hello arrives after the reply timeout, as soon as it arrives', async () => {
      const store = board();
      const hub = busHub();
      hub.link('first', { delayMs: (frame) => (isHello(frame) ? 400 : 0) });
      const first = await instance(store, { bus: hub.view('first'), aloneProbeMs: 60_000 });
      const second = await instance(store, {
        bus: hub.view('second'),
        aloneProbeMs: 60_000,
        peerReplyTimeoutMs: 100,
      });
      const a = await joined(first);

      await connect(second);
      addNote(a.doc, 'in the gap');
      await settle(500);

      const late = await joined(second);
      await late.until(() => noteTexts(late.doc).includes('in the gap'));
    });
  });

  describe('an update whose own PUBLISH reached no peer', () => {
    const isDocUpdate = (frame: Uint8Array) => decodeFrame(frame)?.type === 'doc-update';

    /** Two instances on one board, both serving a client and in sync. */
    async function pair(firstBus: (hub: ReturnType<typeof busHub>) => Bus) {
      const store = board();
      const hub = busHub();
      const first = await instance(store, { bus: firstBus(hub), aloneProbeMs: 60_000 });
      const second = await instance(store, { bus: hub.view('second'), aloneProbeMs: 60_000 });
      const a = await joined(first);
      const b = await joined(second);
      addNote(a.doc, 'seed');
      await b.until(() => noteTexts(b.doc).includes('seed'));
      return { hub, a, b };
    }

    it('is caught up when its count showed the peer down for that one frame', async () => {
      let armed = false;
      const { hub, a, b } = await pair((h) => h.view('first'));
      // The second instance's subscriber is down for exactly the next doc update.
      hub.link('second', {
        miss: (frame) => {
          if (!armed || !isDocUpdate(frame)) return false;
          armed = false;
          return true;
        },
      });

      armed = true;
      addNote(a.doc, 'k-0');
      await settle();
      expect(armed).toBe(false);
      addNote(a.doc, 'k-1');
      await settle();
      // The peer publishes presence: the first instance stops being alone.
      b.awareness.setLocalState({ name: 'Bob' });
      addNote(a.doc, 'k-2');

      await b.until(() => ['k-0', 'k-1', 'k-2'].every((t) => noteTexts(b.doc).includes(t)));
    });

    it('is caught up at the next PUBLISH that reaches a peer when it failed', async () => {
      let armed = false;
      const { a, b } = await pair((hub) => {
        const view = hub.view('first');
        return {
          ...view,
          async publish(channel, message) {
            if (armed && isDocUpdate(message.data)) {
              armed = false;
              throw new Error('Connection is closed.');
            }
            return view.publish(channel, message);
          },
        };
      });

      armed = true;
      addNote(a.doc, 'k-0');
      await settle();
      expect(armed).toBe(false);
      addNote(a.doc, 'k-1');

      await b.until(() => ['k-0', 'k-1'].every((t) => noteTexts(b.doc).includes(t)));
    });

    it('is caught up when a peer showed up while its PUBLISH was in flight', async () => {
      let armed = false;
      let missing = false;
      const { hub, a, b } = await pair((h) => {
        const view = h.view('first');
        return {
          ...view,
          async publish(channel, message) {
            if (armed && isDocUpdate(message.data)) {
              armed = false;
              // A welcome for some third instance arrives before this PUBLISH's count...
              const data = welcomeFrame('third', null);
              await h.view('second').publish(channel, { origin: 'second', data });
              // ...and the count misses the second instance's subscriber.
              missing = true;
            }
            return view.publish(channel, message);
          },
        };
      });
      hub.link('second', {
        miss: (frame) => {
          if (!missing || !isDocUpdate(frame)) return false;
          missing = false;
          return true;
        },
      });

      armed = true;
      addNote(a.doc, 'in flight');

      await b.until(() => noteTexts(b.doc).includes('in flight'));
    });
  });

  describe('a catch-up that Redis keeps rejecting', () => {
    const LIMIT = 1_000;
    const isDocUpdate = (frame: Uint8Array) => decodeFrame(frame)?.type === 'doc-update';

    it('is retried at most once per probe interval, not on its own presence PUBLISH', async () => {
      const store = board();
      const hub = busHub();
      const view = hub.view('first');
      let rejecting = true;
      let attempts = 0;
      const first = await instance(store, {
        aloneProbeMs: 400,
        bus: {
          ...view,
          async publish(channel, message) {
            // A Redis round trip, which is all that would pace a retry loop.
            await new Promise((resolve) => setTimeout(resolve, 1));
            if (isDocUpdate(message.data) && message.data.byteLength > LIMIT) {
              attempts += 1;
              if (rejecting) throw new Error('ERR max request size exceeded');
            }
            return view.publish(channel, message);
          },
        },
      });
      const a = await joined(first);
      a.awareness.setLocalState({ name: 'Ada' });
      // The first instance misses the second one's hello, so it stays alone...
      hub.link('first', { deaf: true });
      const second = await instance(store, { bus: hub.view('second'), aloneProbeMs: 400 });
      const b = await joined(second);
      hub.link('first', {});
      // ...for a stretch of edits bigger than Redis accepts in one PUBLISH.
      a.doc.transact(() => {
        for (let i = 0; i < 5; i++) addNote(a.doc, `${i}${'x'.repeat(300)}`);
      });
      await settle(500);
      attempts = 0;

      // The second instance's presence probe tells the first it is not alone.
      b.awareness.setLocalState({ name: 'Bob' });
      await settle(1_000);

      expect(attempts).toBeGreaterThanOrEqual(1);
      expect(attempts).toBeLessThanOrEqual(4);

      // Once Redis accepts it, the next retry gets through.
      rejecting = false;
      await b.until(() => noteTexts(b.doc).length === 5);
    });
  });

  describe('a catch-up too large for one PUBLISH (#92)', () => {
    const CAP = 1_000;
    const isDocUpdate = (frame: Uint8Array) => decodeFrame(frame)?.type === 'doc-update';
    const isReload = (frame: Uint8Array) => decodeControlFrame(frame)?.type === 'reload';

    /**
     * A lone first instance that missed the second one's hello, with a stretch of
     * skipped edits over `CAP` bytes. `publish` wraps the first instance's PUBLISHes.
     */
    async function behind(
      publish: (send: () => Promise<number>, data: Uint8Array) => Promise<number>,
    ) {
      const store = board();
      const hub = busHub();
      const view = hub.view('first');
      const events: Record<string, unknown>[] = [];
      // Long enough that the edits below aren't sent as the lone instance's probe.
      const first = await instance(store, {
        aloneProbeMs: 1_000,
        maxCatchUpBytes: CAP,
        log: (event) => events.push(event),
        bus: {
          ...view,
          publish: (channel, message) =>
            publish(() => view.publish(channel, message), message.data),
        },
      });
      const a = await joined(first);
      hub.link('first', { deaf: true });
      // Short enough that the second instance's presence goes out after the settle below.
      const second = await instance(store, { bus: hub.view('second'), aloneProbeMs: 400 });
      const b = await joined(second);
      hub.link('first', {});
      a.doc.transact(() => {
        for (let i = 0; i < 5; i++) addNote(a.doc, `${i}${'x'.repeat(300)}`);
      });
      await settle(500);
      expect(noteTexts(b.doc)).toHaveLength(0);
      return { a, b, events };
    }

    it('caps catch-ups so the largest PUBLISH, headers included, stays within 1 MB', () => {
      const largest = encodeBusMessage({
        origin: 'x'.repeat(255),
        data: updateFrame(new Uint8Array(MAX_CATCH_UP_BYTES)),
      });
      expect(largest.byteLength).toBeLessThanOrEqual(MAX_MESSAGE_BYTES);
    });

    it('publishes a reload frame instead, and the peer reloads the edits from the store', async () => {
      const sizes: number[] = [];
      let reloads = 0;
      const { b, events } = await behind((send, data) => {
        if (isDocUpdate(data)) sizes.push(data.byteLength);
        if (isReload(data)) reloads += 1;
        return send();
      });

      // The second instance's presence tells the first it is not alone.
      b.awareness.setLocalState({ name: 'Bob' });

      await b.until(() => noteTexts(b.doc).length === 5);
      expect(reloads).toBe(1);
      expect(sizes.every((size) => size <= CAP + 16)).toBe(true);
      expect(events).toContainEqual(expect.objectContaining({ event: 'catch_up_reload' }));
    });

    it('sends the reload again at the next probe when it reached no peer', async () => {
      let reloads = 0;
      const { b } = await behind(async (send, data) => {
        if (isReload(data)) {
          reloads += 1;
          if (reloads === 1) throw new Error('Connection is closed.');
        }
        return send();
      });

      b.awareness.setLocalState({ name: 'Bob' });

      await b.until(() => noteTexts(b.doc).length === 5);
      expect(reloads).toBe(2);
    });
  });

  it('reloads the board from the store when another instance sends a reload frame', async () => {
    const store = new MemoryStore();
    const { id } = store.addBoard('room');
    const bus = createMemoryBus();
    const url = await instance(store, { bus, reloadIntervalMs: 0 });
    const watcher = await joined(url);
    const elsewhere = new Y.Doc();
    elsewhere.on('update', (update: Uint8Array) => void store.append(id, [update], 'elsewhere'));
    addNote(elsewhere, 'stored, never published');
    await settle();
    expect(noteTexts(watcher.doc)).toHaveLength(0);

    await bus.publish(boardChannel(id), { origin: 'elsewhere', data: RELOAD_FRAME });

    await watcher.until(() => noteTexts(watcher.doc).includes('stored, never published'));
  });

  it('stops waiting for replies when the gateway closes mid-announce', async () => {
    const store = board();
    const hub = busHub();
    hub.link('first', { drop: () => true });
    const first = await instance(store, { bus: hub.view('first') });
    await joined(first);
    const gateway = createSyncGateway({
      bus: hub.view('second'),
      store,
      log: quiet,
      peerReplyTimeoutMs: 60_000,
    });
    const server = await serveGateway(gateway);
    const pending = connect(`${server.url}/api/sync/room`).catch(() => null);
    await settle();

    const started = performance.now();
    await server.close();

    expect(performance.now() - started).toBeLessThan(2_000);
    await pending;
  });

  it('counts only new content from the bus towards compaction, so a catch-up repeat is free', async () => {
    const store = new MemoryStore();
    const { id } = store.addBoard('room');
    const bus = createMemoryBus();
    const background: Promise<unknown>[] = [];
    const url = await instance(store, {
      bus,
      compactAfter: 3,
      waitUntil: (p) => void background.push(p),
    });
    const watcher = await joined(url);
    const source = new Y.Doc();
    const updates: Uint8Array[] = [];
    source.on('update', (u: Uint8Array) => updates.push(u));
    addNote(source, 'once');
    const [update] = updates;
    if (!update) throw new Error('no update');

    for (let i = 0; i < 5; i++) {
      await bus.publish(`board:${id}`, { origin: 'elsewhere', data: updateFrame(update) });
    }
    await watcher.until(() => noteTexts(watcher.doc).includes('once'));
    await settle();

    expect(background).toHaveLength(0);
  });

  it('relays only what is new from a bus update, so a catch-up repeat reaches no socket', async () => {
    const store = new MemoryStore();
    const { id } = store.addBoard('room');
    const bus = createMemoryBus();
    const url = await instance(store, { bus });
    const writer = await joined(url);
    addNote(writer.doc, 'known');
    await vi.waitFor(() => expect(noteTexts(store.docOf(id))).toEqual(['known']));
    const raw = await connect(url);
    await settle();
    const before = raw.received.length;
    const known = Y.encodeStateAsUpdate(store.docOf(id));

    await bus.publish(boardChannel(id), { origin: 'elsewhere', data: updateFrame(known) });
    await settle();
    expect(raw.received.length).toBe(before);

    const extended = new Y.Doc();
    Y.applyUpdate(extended, known);
    addNote(extended, 'new');
    const catchUp = Y.encodeStateAsUpdate(extended);
    await bus.publish(boardChannel(id), { origin: 'elsewhere', data: updateFrame(catchUp) });
    const [relayed] = (await raw.waitFor(before + 1)).slice(before);
    const update = relayed && decodeFrame(relayed);
    expect(update?.type).toBe('doc-update');
    expect(relayed?.byteLength).toBeLessThan(updateFrame(catchUp).byteLength);
  });

  it('does not load a closed room to catch peers up while it unsubscribes', async () => {
    const store = new MemoryStore();
    const { id } = store.addBoard('room');
    const memory = createMemoryBus();
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    let unsubscribing = false;
    const bus: Bus = {
      ...memory,
      async subscribe(channel, handler) {
        const unsubscribe = await memory.subscribe(channel, handler);
        return async () => {
          unsubscribing = true;
          await held;
          await unsubscribe();
        };
      },
    };
    const events: Record<string, unknown>[] = [];
    // No reload spacing, so a load would start at once.
    const url = await instance(store, {
      bus,
      log: (event) => events.push(event),
      reloadIntervalMs: 0,
    });
    const a = await joined(url);
    addNote(a.doc, 'skipped while alone');
    await vi.waitFor(() => expect(noteTexts(store.docOf(id))).toHaveLength(1));
    const load = vi.spyOn(store, 'load');

    await a.disconnect();
    await vi.waitFor(() => expect(unsubscribing).toBe(true));
    await memory.publish(boardChannel(id), { origin: 'elsewhere', data: remotePresence() });
    await settle();
    release();

    expect(load).not.toHaveBeenCalled();
    expect(events.some((event) => event.event === 'board_load_fail')).toBe(false);
  });
});

describe('Room catch-up with nothing skipped (#36)', () => {
  it('publishes presence without loading the board', async () => {
    const store = new MemoryStore();
    const board = store.addBoard('room');
    const bus = createMemoryBus();
    const room = new Room({
      board,
      store,
      bus,
      instanceId: 'here',
      log: quiet,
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
    const load = vi.spyOn(store, 'load');

    await bus.publish(boardChannel(board.id), { origin: 'elsewhere', data: remotePresence() });
    await room.drained();

    expect(load).not.toHaveBeenCalled();
    await room.close();
  });
});
