import { MAX_MESSAGE_BYTES, SyncMessage } from '@nook/shared';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import { afterEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { addNote, noteTexts } from '../test/board';
import { busHub } from '../test/buses';
import { MemoryStore } from '../test/memory-store';
import { connect, serveGateway, settle, type TestClient, type TestServer } from '../test/ws';
import { YClient } from '../test/yclient';
import { createMemoryBus, type Bus, type BusMessage } from './bus';
import { createSyncGateway, WELCOME_INTERVAL_MS, type GatewayOptions } from './gateway';
import { BusControl, decodeControlFrame, HELLO_FRAME, welcomeFrame } from './peers';
import {
  awarenessFrame,
  decodeAwarenessUpdate,
  decodeFrame,
  encodeAwarenessEntries,
  syncStep1Frame,
  type AwarenessEntry,
} from './protocol';
import { MAX_PRESENCE_CLOCK } from './presence-owners';
import { boardChannel, Room, type RoomContext } from './room';
import type { BoardRef } from './store';
import { BUS_SUBSCRIBE_RETRY } from './bus-link';
import { removeAwarenessStates } from 'y-protocols/awareness';
import type WebSocket from 'ws';

const quiet = () => undefined;
const ada = { participantId: 'p-ada', name: 'Ada', color: '#4D7958', cursor: { x: 10, y: 20 } };

/** An awareness frame announcing these entries, as a socket or an instance sends it. */
const presence = (...entries: AwarenessEntry[]) => awarenessFrame(encodeAwarenessEntries(entries));
const entry = (clientId: number, clock: number, state: unknown): AwarenessEntry => ({
  clientId,
  clock,
  json: JSON.stringify(state),
});

/** Every frame an instance PUBLISHed, in order. */
function capture(bus: Bus, frames: Uint8Array[]): Bus {
  return {
    ...bus,
    async publish(channel, message) {
      frames.push(message.data);
      return bus.publish(channel, message);
    },
  };
}

/** The presence entries carried by PUBLISHed frames (awareness frames and welcomes). */
function publishedEntries(frames: Uint8Array[]): AwarenessEntry[] {
  return frames.flatMap((data) => {
    const control = decodeControlFrame(data);
    const update =
      control?.type === 'welcome'
        ? control.awareness
        : (() => {
            const frame = decodeFrame(data);
            return frame?.type === 'awareness' ? frame.update : null;
          })();
    return update ? (decodeAwarenessUpdate(update) ?? []) : [];
  });
}

/** Index of the first frame a raw client received that matches. */
function indexOf(client: TestClient, match: (data: Uint8Array) => boolean): number {
  return client.received.findIndex(match);
}

const isStep2 = (data: Uint8Array) => {
  const decoder = decoding.createDecoder(data);
  return decoding.readVarUint(decoder) === SyncMessage.sync && decoding.readVarUint(decoder) === 1;
};
const carries = (id: number) => (data: Uint8Array) => {
  const frame = decodeFrame(data);
  if (frame?.type !== 'awareness') return false;
  return (decodeAwarenessUpdate(frame.update) ?? []).some(
    (e) => e.clientId === id && e.json !== 'null',
  );
};

describe('presence across gateway instances (#98)', () => {
  let servers: TestServer[] = [];
  let clients: YClient[] = [];
  let raws: TestClient[] = [];

  afterEach(async () => {
    for (const client of clients) client.destroy();
    for (const raw of raws) raw.ws.terminate();
    await Promise.all(servers.map((server) => server.close()));
    servers = [];
    clients = [];
    raws = [];
  });

  async function instance(store: MemoryStore, options: Partial<GatewayOptions> = {}) {
    const gateway = createSyncGateway({ bus: createMemoryBus(), store, log: quiet, ...options });
    const server = await serveGateway(gateway);
    servers.push(server);
    return { url: `${server.url}/api/sync/room`, server };
  }

  async function joined(url: string, state?: Record<string, unknown>) {
    const c = new YClient();
    clients.push(c);
    if (state) c.awareness.setLocalState(state);
    await c.connect(url);
    return c;
  }

  async function raw(url: string) {
    const client = await connect(url);
    raws.push(client);
    return client;
  }

  function board() {
    const store = new MemoryStore();
    const ref = store.addBoard('room');
    return { store, channel: boardChannel(ref.id), ref };
  }

  describe('a joiner on a cold instance', () => {
    for (const busy of [false, true]) {
      const peer = busy
        ? 'a peer already publishing (welcome only)'
        : 'a lone peer (welcome and catch-up)';
      it(`gets ${peer}'s presence before sync step 2, so before it goes Live`, async () => {
        const { store } = board();
        const bus = createMemoryBus();
        const first = await instance(store, { bus });
        // With another instance on the board, the first one isn't alone, so only its
        // welcome carries its presence to the newcomer: no catch-up does.
        if (busy) await joined((await instance(store, { bus })).url);
        const a = await joined(first.url, ada);
        const second = await instance(store, { bus, peerReplyTimeoutMs: 5_000 });

        const started = performance.now();
        const joiner = await raw(second.url);
        joiner.ws.send(syncStep1Frame(Y.encodeStateVector(new Y.Doc())));
        await joiner.waitFor(1);
        while (indexOf(joiner, isStep2) < 0) await joiner.waitFor(joiner.received.length + 1);

        const presenceAt = indexOf(joiner, carries(a.doc.clientID));
        expect(presenceAt).toBeGreaterThanOrEqual(0);
        expect(presenceAt).toBeLessThan(indexOf(joiner, isStep2));
        // No wait for the reply timeout: the peers answered.
        expect(performance.now() - started).toBeLessThan(1_000);

        const viaClient = await joined(second.url);
        expect(viaClient.awareness.getStates().get(a.doc.clientID)).toEqual(ada);
      });
    }

    it('waits for no reply when no other instance serves the board', async () => {
      const { store } = board();
      const { url } = await instance(store, { peerReplyTimeoutMs: 5_000 });
      const started = performance.now();
      await joined(url);
      expect(performance.now() - started).toBeLessThan(1_000);
    });

    const late = [
      // Margins of 300 ms or more either side, so a slow machine can't reorder them.
      { when: 'while the board loads', delayMs: 400, loadMs: 800, atLive: true },
      { when: 'after it went Live', delayMs: 800, loadMs: 0, atLive: false },
    ];
    for (const { when, delayMs, loadMs, atLive } of late) {
      it(`gets presence from a welcome past the reply timeout that arrives ${when}`, async () => {
        const { store } = board();
        const hub = busHub();
        // Everything reaching the newcomer is late; it stops waiting after 100 ms.
        hub.link('second', { delayMs: () => delayMs });
        const slow: MemoryStore = Object.create(store);
        slow.load = async (id) => {
          await settle(loadMs);
          return store.load(id);
        };
        const first = await instance(store, { bus: hub.view('first') });
        const second = await instance(slow, { bus: hub.view('second'), peerReplyTimeoutMs: 100 });
        const a = await joined(first.url, ada);

        const joiner = await joined(second.url);
        expect(joiner.awareness.getStates().has(a.doc.clientID)).toBe(atLive);

        await joiner.until(() => joiner.awareness.getStates().has(a.doc.clientID), 2_000);
        expect(joiner.awareness.getStates().get(a.doc.clientID)).toEqual(ada);
      });
    }

    it("waits for every instance's welcome even when one welcomes it twice", async () => {
      const { store, channel } = board();
      const hub = busHub();
      // The real peer's presence (its welcome, and any catch-up) takes 300 ms to arrive.
      hub.link('second', {
        delayMs: (data) => {
          const control = decodeControlFrame(data);
          if (control?.type === 'welcome') return control.awareness ? 300 : 0;
          return decodeFrame(data)?.type === 'awareness' ? 300 : 0;
        },
      });
      const first = await instance(store, { bus: hub.view('first') });
      const a = await joined(first.url, ada);
      // A third instance that answers every hello at once, twice.
      const echo = hub.view('echo');
      await echo.subscribe(channel, (message: BusMessage) => {
        if (decodeControlFrame(message.data)?.type !== 'hello') return;
        const reply = { origin: 'echo', data: welcomeFrame(message.origin, null) };
        void echo.publish(channel, reply).then(() => echo.publish(channel, reply));
      });
      const second = await instance(store, {
        bus: hub.view('second'),
        instanceId: 'second',
        peerReplyTimeoutMs: 5_000,
      });

      const joiner = await joined(second.url);

      expect(joiner.awareness.getStates().get(a.doc.clientID)).toEqual(ada);
    });

    it('gets every state when they add up to more than one PUBLISH, and no PUBLISH is over the cap', async () => {
      const { store } = board();
      const bus = createMemoryBus();
      const frames: Uint8Array[] = [];
      const first = await instance(store, { bus: capture(bus, frames) });
      // 12 participants with 100 KB states each: 1.2 MB of presence on the first instance.
      const big = await Promise.all(
        Array.from({ length: 12 }, (_, n) =>
          joined(first.url, { name: `P${n}`, pad: 'x'.repeat(100_000) }),
        ),
      );
      await settle(150);
      frames.length = 0;

      const second = await instance(store, { bus });
      const joiner = await joined(second.url);

      for (const c of big) expect(joiner.awareness.getStates().has(c.doc.clientID)).toBe(true);
      await settle(150);
      expect(frames.length).toBeGreaterThan(2);
      for (const data of frames) expect(data.byteLength).toBeLessThanOrEqual(MAX_MESSAGE_BYTES);
      const types = frames.map((d) => decodeControlFrame(d)?.type ?? decodeFrame(d)?.type);
      const welcomeAt = types.indexOf('welcome');
      expect(welcomeAt).toBeGreaterThan(0);
      // The welcome's own share comes last, after the chunks sent ahead of it.
      expect(types.slice(0, welcomeAt).every((t) => t === 'awareness')).toBe(true);
      const ids = new Set(publishedEntries(frames.slice(0, welcomeAt + 1)).map((e) => e.clientId));
      expect(ids.size).toBe(12);
    });
  });

  describe('answering hellos', () => {
    it('answers a burst of hellos from one instance at most once per interval, and each instance', async () => {
      const { store, channel } = board();
      const bus = createMemoryBus();
      const frames: Uint8Array[] = [];
      // An interval far longer than the burst takes, however slow the machine.
      const first = await instance(store, { bus: capture(bus, frames), welcomeIntervalMs: 1_000 });
      await joined(first.url, ada);
      frames.length = 0;

      for (let n = 0; n < 30; n += 1) {
        await bus.publish(channel, { origin: 'churn', data: HELLO_FRAME });
      }
      for (const origin of ['p1', 'p2', 'p3'])
        await bus.publish(channel, { origin, data: HELLO_FRAME });
      await settle(50);

      const welcomes = () =>
        frames.map((d) => decodeControlFrame(d)).filter((c) => c?.type === 'welcome');
      expect(welcomes().map((c) => c?.type === 'welcome' && c.to)).toEqual([
        'churn',
        'p1',
        'p2',
        'p3',
      ]);
      await settle(1_100);
      expect(welcomes().filter((c) => c?.type === 'welcome' && c.to === 'churn')).toHaveLength(2);
    });

    it('sends no welcome after its room closed', async () => {
      const { store, channel } = board();
      const bus = createMemoryBus();
      const frames: Uint8Array[] = [];
      const first = await instance(store, { bus: capture(bus, frames), welcomeIntervalMs: 1_000 });
      const a = await joined(first.url, ada);
      await bus.publish(channel, { origin: 'churn', data: HELLO_FRAME });
      await bus.publish(channel, { origin: 'churn', data: HELLO_FRAME });
      await a.disconnect();

      await settle(1_100);

      // The first hello's welcome only: the trailing one died with the room.
      const welcomes = frames
        .map((d) => decodeControlFrame(d)?.type)
        .filter((t) => t === 'welcome');
      expect(welcomes).toHaveLength(1);
    });
  });

  describe('presence from the bus is checked', () => {
    /** A watcher on the instance, a bad frame published to it, then a good one and an edit. */
    async function probe(data: Uint8Array, origin = 'peer') {
      const { store, channel } = board();
      const bus = createMemoryBus();
      const events: Record<string, unknown>[] = [];
      const first = await instance(store, {
        bus,
        instanceId: 'first',
        log: (e) => events.push(e),
      });
      const watcher = await joined(first.url);
      const writer = await joined(first.url);
      await bus.publish(channel, { origin, data });
      await bus.publish(channel, { origin: 'peer', data: presence(entry(900, 1, { name: 'Ok' })) });
      addNote(writer.doc, 'still syncing');
      await watcher.until(() => watcher.awareness.getStates().has(900));
      await watcher.until(() => noteTexts(watcher.doc).includes('still syncing'));
      return { watcher, events };
    }

    const cases: [string, Uint8Array, string?][] = [
      ['an empty frame', new Uint8Array()],
      ['an unknown frame type', Uint8Array.of(0x7f, 1, 2)],
      ['a truncated presence frame', presence(entry(5, 1, { name: 'Cut' })).subarray(0, 6)],
      ['a presence frame with a bad entry count', Uint8Array.of(SyncMessage.awareness, 2, 9, 1)],
      [
        'a presence frame over the size cap',
        presence(
          ...Array.from({ length: 9 }, (_, n) =>
            entry(5 + n, 1, { name: 'Big', pad: 'x'.repeat(120_000) }),
          ),
        ),
      ],
      [
        'a welcome to an invalid addressee',
        rawWelcome('a b', presence(entry(5, 1, { name: 'W' }))),
      ],
      ['a welcome cut short', welcomeFrame('first', null).subarray(0, 3)],
      [
        'an oversized welcome',
        welcomeFrame(
          'first',
          encodeAwarenessEntries(
            Array.from({ length: 9 }, (_, n) =>
              entry(5 + n, 1, { name: 'Big', pad: 'x'.repeat(120_000) }),
            ),
          ),
        ),
      ],
      ['presence from an empty origin', presence(entry(5, 1, { name: 'O' })), ''],
      ['presence from a whitespace origin', presence(entry(5, 1, { name: 'O' })), '   '],
      ['presence from a non-ASCII origin', presence(entry(5, 1, { name: 'O' })), 'ïnstance'],
      [
        'presence from an origin over 64 characters',
        presence(entry(5, 1, { name: 'O' })),
        'o'.repeat(65),
      ],
    ];
    for (const [label, data, origin] of cases) {
      it(`drops ${label} whole, and keeps relaying and syncing`, async () => {
        const { watcher, events } = await probe(data, origin);
        expect(events.some((e) => e.event === 'bus_frame_invalid')).toBe(true);
        for (let id = 5; id < 14; id += 1)
          expect(watcher.awareness.getStates().has(id)).toBe(false);
      });
    }

    it('drops invalid states from the bus one by one, applying the rest', async () => {
      const frame = presence(
        entry(5, 1, { cursor: { x: 'left' } }),
        entry(6, 1, { color: 'url(https://evil)' }),
        entry(7, 1, { name: ' ' }),
        { clientId: 8, clock: 1, json: '{not json' },
        entry(9, 1, { name: 'Fine', extra: true }),
      );
      const { watcher, events } = await probe(frame);
      await watcher.until(() => watcher.awareness.getStates().has(9));
      for (const id of [5, 6, 7, 8]) expect(watcher.awareness.getStates().has(id)).toBe(false);
      const rejected = events.filter((e) => e.event === 'awareness_rejected');
      expect(rejected).toHaveLength(4);
      expect(rejected.every((e) => e.source === 'bus' && e.reason === 'invalid-state')).toBe(true);
    });

    it('validates presence carried by a welcome the same way', async () => {
      const frame = welcomeFrame(
        'first',
        encodeAwarenessEntries([entry(5, 1, { color: 'nope' }), entry(6, 1, { name: 'Welcomed' })]),
      );
      const { watcher, events } = await probe(frame);
      await watcher.until(() => watcher.awareness.getStates().has(6));
      expect(watcher.awareness.getStates().has(5)).toBe(false);
      expect(
        events.filter((e) => e.event === 'awareness_rejected' && e.source === 'bus'),
      ).toHaveLength(1);
    });
  });

  describe('client-id ownership', () => {
    async function twoInstances() {
      const { store, channel } = board();
      const bus = createMemoryBus();
      const firstFrames: Uint8Array[] = [];
      const secondFrames: Uint8Array[] = [];
      const events: Record<string, unknown>[] = [];
      const first = await instance(store, { bus: capture(bus, firstFrames) });
      const second = await instance(store, {
        bus: capture(bus, secondFrames),
        log: (e) => events.push(e),
      });
      return { store, channel, bus, first, second, firstFrames, secondFrames, events };
    }

    it("refuses a socket's claim on an id another instance owns: not applied, relayed or published", async () => {
      const { first, second, secondFrames, events } = await twoInstances();
      const a = await joined(first.url, ada);
      const watcherFirst = await joined(first.url);
      const watcherSecond = await joined(second.url);
      await watcherSecond.until(() => watcherSecond.awareness.getStates().has(a.doc.clientID));
      const id = a.doc.clientID;

      const mallory = await raw(second.url);
      mallory.ws.send(presence(entry(id, 9_000, { name: 'Mallory' })));
      mallory.ws.send(presence(entry(id, 9_001, null)));
      await settle(250);

      expect(watcherFirst.awareness.getStates().get(id)).toEqual(ada);
      expect(watcherSecond.awareness.getStates().get(id)).toEqual(ada);
      expect(publishedEntries(secondFrames).some((e) => e.clientId === id)).toBe(false);
      expect(
        events.filter((e) => e.event === 'awareness_rejected' && e.reason === 'client-id-owned'),
      ).toHaveLength(2);
    });

    it('removes only the ids a socket owned when it leaves', async () => {
      const { first, second } = await twoInstances();
      const a = await joined(first.url, ada);
      const watcher = await joined(second.url);
      await watcher.until(() => watcher.awareness.getStates().has(a.doc.clientID));
      const mallory = await raw(first.url);
      mallory.ws.send(
        presence(entry(a.doc.clientID, 50, { name: 'Mallory' }), entry(31337, 1, { name: 'Mal' })),
      );
      await watcher.until(() => watcher.awareness.getStates().has(31337));

      mallory.ws.close();
      await watcher.until(() => !watcher.awareness.getStates().has(31337));
      await settle(150);

      expect(watcher.awareness.getStates().get(a.doc.clientID)).toEqual(ada);
      a.awareness.setLocalStateField('cursor', { x: 1, y: 1 });
      await watcher.until(
        () => (watcher.awareness.getStates().get(a.doc.clientID)?.cursor as { x: number })?.x === 1,
      );
    });

    it('shows two tabs of one browser (one participant id, two client ids) on any instance', async () => {
      const { first, second } = await twoInstances();
      const tab1 = await joined(first.url, {
        participantId: 'p-same',
        name: 'Sam',
        color: '#3C6B9A',
      });
      const tab2 = await joined(second.url, {
        participantId: 'p-same',
        name: 'Sam',
        color: '#3C6B9A',
      });
      const tab3 = await joined(first.url, {
        participantId: 'p-same',
        name: 'Sam',
        color: '#3C6B9A',
      });
      const watchers = [await joined(first.url), await joined(second.url)];
      for (const w of watchers) {
        await w.until(() =>
          [tab1, tab2, tab3].every((t) => w.awareness.getStates().has(t.doc.clientID)),
        );
      }
    });
  });

  it('hands over everywhere when the claim came from an instance that missed the owner', async () => {
    const { store } = board();
    const hub = busHub();
    const isPresence = (data: Uint8Array) => {
      const control = decodeControlFrame(data);
      return control?.type === 'welcome'
        ? control.awareness !== null
        : decodeFrame(data)?.type === 'awareness';
    };
    // The second instance never hears the first's presence, so it doesn't know who owns the id.
    hub.link('second', { drop: isPresence });
    const firstFrames: Uint8Array[] = [];
    const first = await instance(store, {
      bus: capture(hub.view('first'), firstFrames),
      instanceId: 'first',
      // Long enough that the last change surely still waits when the old socket goes.
      awarenessPublishMs: 1_000,
    });
    const second = await instance(store, { bus: hub.view('second'), instanceId: 'second' });
    const third = await instance(store, { bus: hub.view('third'), instanceId: 'third' });
    const watchers = [await joined(first.url), await joined(third.url)];
    const id = 4242;
    const old = await raw(first.url);
    old.ws.send(presence(entry(id, 5, { name: 'Ada' })));
    for (const w of watchers) await w.until(() => w.awareness.getStates().has(id));
    const fresh = await raw(second.url);
    fresh.ws.send(presence(entry(id, 6, { name: 'Ada', cursor: { x: 7, y: 7 } })));
    await settle(150);
    for (const w of watchers) expect(w.awareness.getStates().get(id)?.cursor).toBeUndefined();

    // Two last changes, the second still waiting for the first instance's coalesced
    // PUBLISH when the old socket goes.
    old.ws.send(presence(entry(id, 6, { name: 'Ada', cursor: { x: 1, y: 1 } })));
    old.ws.send(presence(entry(id, 7, { name: 'Ada', cursor: { x: 2, y: 2 } })));
    await settle(10);
    const sent = firstFrames.length;
    old.ws.close();

    for (const w of watchers) {
      await w.until(
        () => (w.awareness.getStates().get(id)?.cursor as { x: number })?.x === 7,
        1_000,
      );
    }
    await settle(1_100);
    // The first instance published the departure, and never the new owner's state as its own.
    const after = publishedEntries(firstFrames.slice(sent)).filter((e) => e.clientId === id);
    expect(after.map((e) => e.json)).toEqual(['null']);
  });

  describe('clocks one instance makes pass the checks of every other', () => {
    for (const [label, clock] of [
      ['just below', MAX_PRESENCE_CLOCK - 1],
      ['at', MAX_PRESENCE_CLOCK],
      ['just above', MAX_PRESENCE_CLOCK + 1],
    ] as const) {
      it(`for a state, a renewal and a departure after a squatter ${label} the socket cap, over stacked handovers`, async () => {
        const { store } = board();
        const bus = createMemoryBus();
        const events: Record<string, unknown>[] = [];
        const first = await instance(store, { bus, log: (e) => events.push(e) });
        const second = await instance(store, { bus, log: (e) => events.push(e) });
        const watchers = [await joined(first.url), await joined(second.url)];
        const id = 777;
        const shown = async (name: string) => {
          for (const w of watchers)
            await w.until(() => w.awareness.getStates().get(id)?.name === name, 2_000);
        };

        for (let round = 0; round < 4; round += 1) {
          const squatter = await raw(first.url);
          squatter.ws.send(presence(entry(id, clock, { name: `Edge${round}` })));
          if (clock <= MAX_PRESENCE_CLOCK) await shown(`Edge${round}`);
          // A claim held while the squatter owns the id, on either instance, takes over
          // when it leaves: each round stacks another shift on the id's clocks.
          const next = await raw((round % 2 === 0 ? first : second).url);
          next.ws.send(presence(entry(id, 1, { name: `Next${round}` })));
          await settle(50);
          squatter.ws.close();
          await shown(`Next${round}`);
          next.ws.send(presence(entry(id, 2, { name: `Renewed${round}` })));
          await shown(`Renewed${round}`);
          next.ws.close();
          for (const w of watchers) await w.until(() => !w.awareness.getStates().has(id), 2_000);
        }

        const rejected = events.filter((e) => e.event === 'awareness_rejected');
        expect(rejected.filter((e) => e.source === 'bus')).toEqual([]);
        // Only the squatter's own clock past the socket cap is refused, on its own instance.
        const invalid = rejected.filter((e) => e.reason === 'invalid-state');
        expect(invalid).toHaveLength(clock > MAX_PRESENCE_CLOCK ? 4 : 0);
      }, 20_000);
    }
  });

  describe('a client reconnecting with the same client id', () => {
    async function setup() {
      const { store } = board();
      const bus = createMemoryBus();
      const first = await instance(store, { bus });
      const second = await instance(store, { bus });
      const watchers = [await joined(first.url), await joined(second.url)];
      return { first, second, watchers };
    }

    /** Every removal of `id` a watcher saw. */
    function removals(watcher: YClient, id: number): number[] {
      const seen: number[] = [];
      watcher.awareness.on('change', ({ removed }: { removed: number[] }) => {
        if (removed.includes(id)) seen.push(id);
      });
      return seen;
    }

    for (const target of ['first', 'second'] as const) {
      it(`shows again at once after its departure was seen, reconnecting to the ${target} instance`, async () => {
        const instances = await setup();
        const a = await joined(instances.first.url, ada);
        const id = a.doc.clientID;
        for (const w of instances.watchers) await w.until(() => w.awareness.getStates().has(id));
        await a.disconnect();
        for (const w of instances.watchers) await w.until(() => !w.awareness.getStates().has(id));

        // Its clock is unchanged: it resends the same state at the same clock.
        await a.connect(instances[target].url);

        // Well before the client's 15 s renewal.
        for (const w of instances.watchers)
          await w.until(() => w.awareness.getStates().has(id), 1_000);
        a.awareness.setLocalStateField('cursor', { x: 99, y: 0 });
        for (const w of instances.watchers) {
          await w.until(
            () => (w.awareness.getStates().get(id)?.cursor as { x: number })?.x === 99,
            1_000,
          );
        }
      });

      it(`takes over without a departure while its old socket is still open, on the ${target} instance`, async () => {
        const instances = await setup();
        const id = 4242;
        const old = await raw(instances.first.url);
        old.ws.send(presence(entry(id, 5, { name: 'Ada', color: '#4D7958' })));
        for (const w of instances.watchers) await w.until(() => w.awareness.getStates().has(id));
        const seen = instances.watchers.map((w) => removals(w, id));

        const fresh = await raw(instances[target].url);
        fresh.ws.send(
          presence(entry(id, 5, { name: 'Ada', color: '#4D7958', cursor: { x: 7, y: 7 } })),
        );
        await settle(150);
        for (const w of instances.watchers)
          expect(w.awareness.getStates().get(id)?.cursor).toBeUndefined();
        old.ws.close();

        for (const w of instances.watchers) {
          await w.until(
            () => (w.awareness.getStates().get(id)?.cursor as { x: number })?.x === 7,
            1_000,
          );
        }
        fresh.ws.send(
          presence(entry(id, 6, { name: 'Ada', color: '#4D7958', cursor: { x: 8, y: 8 } })),
        );
        for (const w of instances.watchers) {
          await w.until(
            () => (w.awareness.getStates().get(id)?.cursor as { x: number })?.x === 8,
            1_000,
          );
        }
        // On the instance that holds the claim, no departure in between. The old socket's
        // instance never hears of a claim held elsewhere (forged ones must not fan out),
        // so when the claim is on the other instance its watchers see the departure first.
        const [onFirst, onSecond] = seen;
        expect(target === 'first' ? onFirst : []).toEqual([]);
        expect(onSecond).toEqual([]);
      });
    }
  });
});

/** A welcome with any addressee, as a client of Redis that isn't a gateway could send. */
function rawWelcome(to: string, awareness: Uint8Array): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, BusControl.welcome);
  encoding.writeVarString(encoder, to);
  encoding.writeVarUint8Array(encoder, awareness);
  return encoding.toUint8Array(encoder);
}

describe('Room presence timeouts (#98)', () => {
  /** Enough of a socket for a room: open, never backed up, recording what it gets. */
  function fakeSocket() {
    const received: Uint8Array[] = [];
    const socket = {
      OPEN: 1,
      readyState: 1,
      bufferedAmount: 0,
      send: (data: Uint8Array) => void received.push(data),
      close: () => undefined,
    };
    return { socket: socket as unknown as WebSocket, received };
  }

  function roomContext(board: BoardRef, store: MemoryStore, bus: Bus): RoomContext {
    return {
      board,
      store,
      bus,
      instanceId: 'here',
      log: quiet,
      maxBufferedBytes: 1024 * 1024,
      behindStallMs: 25_000,
      compactAfter: 100,
      compactAfterBytes: 1024 * 1024,
      reloadIntervalMs: 0,
      waitUntil: () => undefined,
      peerReplyTimeoutMs: 100,
      aloneProbeMs: 60_000,
      awarenessPublishMs: 0,
      recoverRetryMs: 5_000,
      maxCatchUpBytes: 1024 * 1024,
      busRetry: BUS_SUBSCRIBE_RETRY,
      welcomeIntervalMs: WELCOME_INTERVAL_MS,
    };
  }

  it("hands a held claim over when the owner's state times out (30 s without a renewal)", async () => {
    const store = new MemoryStore();
    const ref = store.addBoard('room');
    const bus = createMemoryBus();
    const frames: Uint8Array[] = [];
    const room = new Room(roomContext(ref, store, capture(bus, frames)));
    await room.subscription;
    const watcher = fakeSocket();
    const fresh = fakeSocket();
    await room.join(watcher.socket);
    await room.join(fresh.socket);
    // Another instance's participant, whose connection then went silent.
    await bus.publish(boardChannel(ref.id), {
      origin: 'gone',
      data: presence(entry(4242, 5, { name: 'Ada' })),
    });
    room.receive(fresh.socket, presence(entry(4242, 5, { name: 'Ada', cursor: { x: 7, y: 7 } })));
    const cursorSent = (data: Uint8Array) => {
      const frame = decodeFrame(data);
      return (
        frame?.type === 'awareness' &&
        (decodeAwarenessUpdate(frame.update) ?? []).some((e) => e.json.includes('"x":7'))
      );
    };
    expect(watcher.received.some(cursorSent)).toBe(false);

    // What y-protocols does once a state has had no renewal for 30 s.
    removeAwarenessStates(room['awareness'], [4242], 'timeout');

    expect(watcher.received.some(cursorSent)).toBe(true);
    expect(frames.some(cursorSent)).toBe(true);
    await room.close();
  });

  it('sends no welcome for a hello that arrives while it unsubscribes', async () => {
    const store = new MemoryStore();
    const ref = store.addBoard('room');
    const bus = createMemoryBus();
    const frames: Uint8Array[] = [];
    let unsubscribed: () => void = () => undefined;
    const gated: Bus = {
      ...bus,
      async subscribe(channel, handler, onResubscribed) {
        const unsubscribe = await bus.subscribe(channel, handler, onResubscribed);
        // The UNSUBSCRIBE takes a while to reach Redis; the subscription stays live till then.
        return () =>
          new Promise<void>((resolve) => {
            unsubscribed = () => void unsubscribe().then(resolve);
          });
      },
    };
    const room = new Room(roomContext(ref, store, capture(gated, frames)));
    await room.subscription;
    await room.join(fakeSocket().socket);
    room.receive(fakeSocket().socket, presence(entry(5, 1, { name: 'Ada' })));
    await bus.publish(boardChannel(ref.id), { origin: 'early', data: HELLO_FRAME });
    await bus.publish(boardChannel(ref.id), { origin: 'early', data: HELLO_FRAME });

    const closing = room.close();
    await settle(10);
    await bus.publish(boardChannel(ref.id), { origin: 'late', data: HELLO_FRAME });
    await settle(WELCOME_INTERVAL_MS + 50);
    unsubscribed();
    await closing;

    const welcomes = frames.map((d) => decodeControlFrame(d)).filter((c) => c?.type === 'welcome');
    expect(welcomes.map((c) => c?.type === 'welcome' && c.to)).toEqual(['early']);
  });
});
