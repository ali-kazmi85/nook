import { afterEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { addNote, noteTexts } from '../test/board';
import { MemoryStore } from '../test/memory-store';
import { connect, serveGateway, settle, type TestServer } from '../test/ws';
import { YClient } from '../test/yclient';
import { busHub, laggingBus, recording, type Published } from '../test/buses';
import { createMemoryBus } from './bus';
import { createSyncGateway, type GatewayOptions } from './gateway';
import { decodeControlFrame } from './peers';
import { decodeFrame, updateFrame } from './protocol';

const quiet = () => undefined;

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
});
