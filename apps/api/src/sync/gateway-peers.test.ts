import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it } from 'vitest';
import { addNote, noteTexts } from '../test/board';
import { MemoryStore } from '../test/memory-store';
import { serveGateway, settle, type TestServer } from '../test/ws';
import { YClient } from '../test/yclient';
import { createMemoryBus, type Bus, type BusHandler } from './bus';
import { createSyncGateway, type GatewayOptions } from './gateway';
import { decodeControlFrame } from './peers';
import { decodeFrame } from './protocol';

const quiet = () => undefined;

/** What one instance PUBLISHed, by frame type. */
type Published = string[];

/** Records the type of every frame published through this wrapper of `bus`. */
function recording(bus: Bus, published: Published): Bus {
  return {
    ...bus,
    async publish(channel, message) {
      const type = decodeControlFrame(message.data)?.type ?? decodeFrame(message.data)?.type;
      published.push(type ?? 'unknown');
      return bus.publish(channel, message);
    },
  };
}

/** An in-process bus that delivers each message `ms` late, like a slow Redis link. */
function laggingBus(ms: number): Bus {
  const emitter = new EventEmitter();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  return {
    async subscribe(channel, handler: BusHandler) {
      emitter.on(channel, handler);
      return async () => void emitter.off(channel, handler);
    },
    async publish(channel, message) {
      const timer = setTimeout(() => {
        timers.delete(timer);
        emitter.emit(channel, message);
      }, ms);
      timers.add(timer);
      return emitter.listenerCount(channel);
    },
    async close() {
      for (const timer of timers) clearTimeout(timer);
      emitter.removeAllListeners();
    },
  };
}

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
    expect(events).toContainEqual(expect.objectContaining({ event: 'bus_alone', alone: true }));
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
    const bus = laggingBus(150);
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
});
