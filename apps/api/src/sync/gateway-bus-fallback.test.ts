import { afterEach, describe, expect, it, vi } from 'vitest';
import { addNote, noteTexts } from '../test/board';
import { busHub } from '../test/buses';
import { MemoryStore } from '../test/memory-store';
import { serveGateway, settle, type TestServer } from '../test/ws';
import { YClient } from '../test/yclient';
import { BusUnavailableError, type Bus } from './bus';
import { createSyncGateway, type GatewayOptions } from './gateway';

/** A bus that fails every SUBSCRIBE and PUBLISH while `outage.down` is set, like Redis down. */
function outageBus(bus: Bus, outage: { down: boolean }): Bus {
  return {
    ...bus,
    async subscribe(channel, handler, onResubscribed) {
      if (outage.down) throw new BusUnavailableError('reconnecting');
      return bus.subscribe(channel, handler, onResubscribed);
    },
    async publish(channel, message) {
      if (outage.down) throw new Error('Connection is closed.');
      return bus.publish(channel, message);
    },
  };
}

/** The gateway while its bus is unavailable (#106), on an in-process hub. */
describe('gateway with its bus subscribe failing (#106)', () => {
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
      peerReplyTimeoutMs: 200,
      busRetry: { initialMs: 50, maxMs: 200 },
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

  it('admits sockets at once, and they sync doc and presence through the instance', async () => {
    const store = new MemoryStore();
    const board = store.addBoard('room');
    const outage = { down: true };
    const events: Record<string, unknown>[] = [];
    const url = await instance(store, {
      bus: outageBus(busHub().view('here'), outage),
      log: (event) => events.push(event),
      // A peer that stayed silent would cost this much; the room doesn't announce itself.
      peerReplyTimeoutMs: 5_000,
    });

    const started = performance.now();
    const a = await joined(url);
    const b = await joined(url);
    expect(performance.now() - started).toBeLessThan(1_000);

    addNote(a.doc, 'from a');
    addNote(b.doc, 'from b');
    a.awareness.setLocalState({ name: 'Ada' });
    await a.until(() => noteTexts(a.doc).length === 2);
    await b.until(() => noteTexts(b.doc).length === 2);
    await b.until(() => b.awareness.getStates().get(a.doc.clientID)?.name === 'Ada');
    expect(noteTexts(store.docOf(board.id))).toEqual(['from a', 'from b']);
    expect(events.map((e) => e.event)).toEqual(
      expect.arrayContaining(['bus_subscribe_fail', 'bus_fallback_local']),
    );
    expect(events.filter((e) => e.event === 'bus_fallback_local')).toHaveLength(1);
  });

  it('resubscribes in the background, and converges with peers on edits from the outage', async () => {
    const store = new MemoryStore();
    store.addBoard('room');
    const hub = busHub();
    const outage = { down: false };
    const firstUrl = await instance(store, { bus: outageBus(hub.view('first'), outage) });
    const a = await joined(firstUrl);
    addNote(a.doc, 'before');

    // Redis goes down: the first instance keeps its room; a second one starts now.
    outage.down = true;
    const events: Record<string, unknown>[] = [];
    const secondUrl = await instance(store, {
      bus: outageBus(hub.view('second'), outage),
      log: (event) => events.push(event),
    });
    const b = await joined(secondUrl);
    await b.until(() => noteTexts(b.doc).includes('before'));
    addNote(a.doc, 'a during outage');
    addNote(b.doc, 'b during outage');
    a.awareness.setLocalState({ name: 'Ada' });
    b.awareness.setLocalState({ name: 'Bo' });
    await settle(300);
    expect(noteTexts(b.doc)).not.toContain('a during outage');
    expect(events.filter((e) => e.event === 'bus_subscribe_fail').length).toBeGreaterThan(1);

    // Redis is back: the first instance's subscriber reconnects, the second's retry works.
    outage.down = false;
    hub.resubscribed('first');

    const all = ['a during outage', 'b during outage', 'before'];
    await a.until(() => noteTexts(a.doc).length === 3);
    await b.until(() => noteTexts(b.doc).length === 3);
    expect(noteTexts(a.doc)).toEqual(all);
    expect(noteTexts(b.doc)).toEqual(all);
    await a.until(() => a.awareness.getStates().get(b.doc.clientID)?.name === 'Bo');
    await b.until(() => b.awareness.getStates().get(a.doc.clientID)?.name === 'Ada');
    expect(events).toContainEqual(
      expect.objectContaining({ event: 'bus_resubscribed', after_fallback: true }),
    );

    // Subscribed again: new edits travel over the bus.
    addNote(b.doc, 'after');
    await a.until(() => noteTexts(a.doc).includes('after'));
    expect(b.closes).toEqual([]);
  });

  it('publishes the presence its sockets set during the outage once it resubscribes', async () => {
    const store = new MemoryStore();
    store.addBoard('room');
    const hub = busHub();
    const outage = { down: false };
    const a = await joined(await instance(store, { bus: outageBus(hub.view('first'), outage) }));
    a.awareness.setLocalState({ name: 'Ada' });

    outage.down = true;
    const b = await joined(await instance(store, { bus: outageBus(hub.view('second'), outage) }));
    b.awareness.setLocalState({ name: 'Bo' });
    await settle(200);

    // No doc edits, so no catch-up carries it: only the restore does, well before the
    // clients' own 15 s renewal.
    outage.down = false;
    await a.until(() => a.awareness.getStates().get(b.doc.clientID)?.name === 'Bo', 2_000);
    await b.until(() => b.awareness.getStates().get(a.doc.clientID)?.name === 'Ada', 2_000);
  });

  it('stops retrying once the room closes', async () => {
    const store = new MemoryStore();
    store.addBoard('room');
    const outage = { down: true };
    const subscribe = vi.fn();
    const bus = outageBus(busHub().view('here'), outage);
    const counting: Bus = {
      ...bus,
      subscribe: (...args) => {
        subscribe();
        return bus.subscribe(...args);
      },
    };
    const url = await instance(store, { bus: counting });
    const a = await joined(url);
    await settle(120);

    await a.disconnect();
    await settle(50);
    const attempts = subscribe.mock.calls.length;
    await settle(400);

    expect(attempts).toBeGreaterThan(1);
    expect(subscribe.mock.calls.length).toBe(attempts);
  });
});
