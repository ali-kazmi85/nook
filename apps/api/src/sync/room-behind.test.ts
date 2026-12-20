import {
  deleteObjects,
  getObjectsMap,
  getObjectsSorted,
  getObjectText,
  MAX_MESSAGE_BYTES,
  SyncCloseCode,
  updateObject,
} from '@nook/shared';
import { addNotes, docOfClient } from '@nook/shared/test-fixtures';
import * as prng from 'lib0/prng';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyAwarenessUpdate, Awareness } from 'y-protocols/awareness';
import type WebSocket from 'ws';
import * as Y from 'yjs';
import { addNote } from '../test/board';
import { MemoryStore } from '../test/memory-store';
import { createMemoryBus, type Bus } from './bus';
import { BUS_SUBSCRIBE_RETRY } from './bus-link';
import { WELCOME_INTERVAL_MS } from './gateway';
import { STEP1_ANSWERS_PER_MINUTE } from './outbox';
import {
  awarenessFrame,
  decodeFrame,
  encodeAwarenessEntries,
  syncStep1Frame,
  updateFrame,
} from './protocol';
import { boardChannel, Room, type RoomContext } from './room';
import type { BoardRef } from './store';

const KB = 1024;

/**
 * A socket whose link can stop reading: while `reading` is off, everything sent stays
 * queued (`bufferedAmount`), the way ws reports a socket the peer doesn't read.
 */
function slowSocket() {
  const received: Uint8Array[] = [];
  const closes: number[] = [];
  const socket = {
    OPEN: 1,
    readyState: 1,
    bufferedAmount: 0,
    reading: true,
    send(data: Uint8Array) {
      received.push(data);
      if (!socket.reading) socket.bufferedAmount += data.byteLength;
    },
    close(code: number) {
      closes.push(code);
      socket.readyState = 3;
    },
  };
  return { socket, ws: socket as unknown as WebSocket, received, closes };
}
type Slow = ReturnType<typeof slowSocket>;

/** The board a socket's frames build, as a y-protocols client applies them. */
function docOf(received: Uint8Array[]): Y.Doc {
  const doc = new Y.Doc();
  for (const data of received) {
    const frame = decodeFrame(data);
    if (frame?.type === 'doc-update') Y.applyUpdate(doc, frame.update);
  }
  return doc;
}

/** The presence a socket's frames build. */
function awarenessOf(received: Uint8Array[]): Map<number, unknown> {
  const awareness = new Awareness(new Y.Doc());
  for (const data of received) {
    const frame = decodeFrame(data);
    if (frame?.type === 'awareness') applyAwarenessUpdate(awareness, frame.update, 'remote');
  }
  const states = new Map(awareness.getStates());
  states.delete(awareness.clientID);
  awareness.destroy();
  return states;
}

const objectsOf = (doc: Y.Doc) => JSON.stringify(getObjectsSorted(doc));

/** A presence frame for one participant (`json` null when they left). */
const presence = (clientId: number, clock: number, state: unknown) =>
  awarenessFrame(encodeAwarenessEntries([{ clientId, clock, json: JSON.stringify(state) }]));

/** Every doc update `doc` makes while `change` runs, in order. */
function updatesOf(doc: Y.Doc, change: () => void): Uint8Array[] {
  const updates: Uint8Array[] = [];
  const capture = (update: Uint8Array) => updates.push(update);
  doc.on('update', capture);
  try {
    change();
  } finally {
    doc.off('update', capture);
  }
  return updates;
}

/**
 * Several tests write and encode boards of megabytes: a few hundred ms alone, past
 * Vitest's 5 s default while another full test run shared the machine (#205).
 */
const BOARDS = { timeout: 30_000 };

describe('Room: a receiver that falls behind is caught up, not closed (#175)', BOARDS, () => {
  let rooms: Room[] = [];
  afterEach(async () => {
    await Promise.all(rooms.map((room) => room.close()));
    rooms = [];
  });

  async function setup(options: Partial<RoomContext> = {}, seed?: Y.Doc) {
    const store = new MemoryStore();
    const board = store.addBoard('room');
    if (seed) await store.append(board.id, [Y.encodeStateAsUpdate(seed)], 'seed');
    const bus = createMemoryBus();
    const events: Record<string, unknown>[] = [];
    const room = new Room(context(board, store, bus, events, options));
    rooms.push(room);
    await room.subscription;
    return { store, board, bus, events, room };
  }

  function context(
    board: BoardRef,
    store: MemoryStore,
    bus: Bus,
    events: Record<string, unknown>[],
    options: Partial<RoomContext>,
  ): RoomContext {
    return {
      board,
      store,
      bus,
      instanceId: 'here',
      log: (event) => events.push(event),
      maxBufferedBytes: 16 * KB,
      behindStallMs: 25_000,
      compactAfter: 10_000,
      compactAfterBytes: 64 * 1024 * 1024,
      reloadIntervalMs: 0,
      waitUntil: () => undefined,
      peerReplyTimeoutMs: 20,
      aloneProbeMs: 60_000,
      awarenessPublishMs: 0,
      recoverRetryMs: 5_000,
      maxCatchUpBytes: 1024 * 1024,
      busRetry: BUS_SUBSCRIBE_RETRY,
      welcomeIntervalMs: WELCOME_INTERVAL_MS,
      ...options,
    };
  }

  /** A socket that joined and was sent the board (its sync step 2). */
  async function synced(room: Room): Promise<Slow> {
    const slow = slowSocket();
    await room.join(slow.ws);
    room.receive(slow.ws, syncStep1Frame(Y.encodeStateVector(new Y.Doc())));
    await vi.waitFor(() =>
      expect(slow.received.filter((d) => decodeFrame(d)?.type === 'doc-update').length).toBe(1),
    );
    return slow;
  }

  /** A participant on this instance whose updates the room takes in. */
  async function sender(room: Room) {
    const slow = slowSocket();
    await room.join(slow.ws);
    return {
      ws: slow.ws,
      async send(updates: Uint8Array[]) {
        for (const update of updates) room.receive(slow.ws, updateFrame(update));
        await room.drained();
      },
    };
  }

  /** Notes of `chars` characters each, one update per note. */
  function notes(doc: Y.Doc, count: number, chars: number): Uint8Array[] {
    return updatesOf(doc, () => {
      for (let i = 0; i < count; i++) addNote(doc, `${i}`.padEnd(chars, 'x'));
    });
  }

  const count = (events: Record<string, unknown>[], name: string) =>
    events.filter((e) => e.event === name).length;

  /** Lets the socket read again, and waits for its catch-up. */
  async function resume(slow: Slow, events: Record<string, unknown>[], catchUps = 1) {
    slow.socket.reading = true;
    slow.socket.bufferedAmount = 0;
    await vi.waitFor(() => expect(count(events, 'ws_caught_up')).toBe(catchUps));
  }

  it('stops sending to a synced socket the cap behind, and catches it up from the live doc once drained', async () => {
    const { events, room } = await setup();
    const receiver = await synced(room);
    const writer = await sender(room);
    const doc = docOfClient(7);
    receiver.socket.reading = false;

    await writer.send(notes(doc, 30, 2_000));

    expect(count(events, 'ws_behind')).toBe(1);
    expect(receiver.closes).toEqual([]);
    // Nothing more was queued for it once it was the cap behind.
    expect(receiver.socket.bufferedAmount).toBeLessThanOrEqual(16 * KB);
    const sentWhileBehind = receiver.received.length;
    await writer.send(notes(doc, 5, 2_000));
    expect(receiver.received.length).toBe(sentWhileBehind);

    await resume(receiver, events);
    expect(objectsOf(docOf(receiver.received))).toBe(objectsOf(doc));
    expect(receiver.closes).toEqual([]);
    const caughtUp = events.find((e) => e.event === 'ws_caught_up');
    expect(caughtUp?.bytes).toBeGreaterThan(0);
    // The room's drain check stops once nobody is behind.
    expect(room['behindCheck']).toBeUndefined();
  });

  it('sends a catch-up over one frame in pieces of at most 1 MB, every one a sync update', async () => {
    const { events, room } = await setup({ maxBufferedBytes: 64 * KB });
    const receiver = await synced(room);
    const writer = await sender(room);
    const doc = docOfClient(7);
    receiver.socket.reading = false;

    await writer.send(notes(doc, 300, 9_000));
    const from = receiver.received.length;
    await resume(receiver, events);

    const catchUp = receiver.received.slice(from);
    expect(catchUp.length).toBeGreaterThan(2);
    for (const data of catchUp) {
      expect(data.byteLength).toBeLessThanOrEqual(MAX_MESSAGE_BYTES);
      // 0 (sync) then 2 (update), never a step 2 (1): the client is synced already.
      expect([data[0], data[1]]).toEqual([0, 2]);
    }
    expect(events.find((e) => e.event === 'ws_caught_up')?.bytes).toBeGreaterThan(
      MAX_MESSAGE_BYTES,
    );
    expect(objectsOf(docOf(receiver.received))).toBe(objectsOf(doc));
  });

  it('counts the catch-up as the step 2 in flight: frames after it flow until the cap beyond it', async () => {
    const { events, room } = await setup();
    const receiver = await synced(room);
    const writer = await sender(room);
    const doc = docOfClient(7);
    receiver.socket.reading = false;
    await writer.send(notes(doc, 40, 2_000));

    // Drained, but the link is still slow: the 80 KB catch-up stays queued.
    receiver.socket.bufferedAmount = 0;
    await vi.waitFor(() => expect(count(events, 'ws_caught_up')).toBe(1));
    expect(receiver.socket.bufferedAmount).toBeGreaterThan(16 * KB);
    const before = receiver.received.length;
    await writer.send(notes(doc, 5, 2_000));
    expect(receiver.received.length).toBe(before + 5);
    expect(count(events, 'ws_behind')).toBe(1);

    // More than the cap beyond it: behind again.
    await writer.send(notes(doc, 10, 2_000));
    expect(count(events, 'ws_behind')).toBe(2);
  });

  it('sends the presence it skipped: current states, and departures of those who left meanwhile', async () => {
    const { events, room } = await setup();
    const receiver = await synced(room);
    const writer = await sender(room);
    const leaver = slowSocket();
    await room.join(leaver.ws);
    room.receive(leaver.ws, presence(501, 1, { name: 'Leaving' }));
    expect(awarenessOf(receiver.received).has(501)).toBe(true);
    receiver.socket.reading = false;
    await writer.send(notes(docOfClient(7), 30, 2_000));
    expect(count(events, 'ws_behind')).toBe(1);

    const arriving = slowSocket();
    await room.join(arriving.ws);
    room.receive(arriving.ws, presence(502, 1, { name: 'Arriving' }));
    room.receive(writer.ws, presence(503, 1, { name: 'Writer' }));
    room.receive(writer.ws, presence(503, 2, { name: 'Writer', cursor: { x: 4, y: 4 } }));
    room.leave(leaver.ws);

    await resume(receiver, events);
    const states = awarenessOf(receiver.received);
    expect(states.get(502)).toEqual({ name: 'Arriving' });
    expect(states.get(503)).toEqual({ name: 'Writer', cursor: { x: 4, y: 4 } });
    expect(states.has(501)).toBe(false);
  });

  it("sends a resync's sync step 1 that it skipped", async () => {
    const { events, room } = await setup();
    const receiver = await synced(room);
    const writer = await sender(room);
    receiver.socket.reading = false;
    await writer.send(notes(docOfClient(7), 30, 2_000));

    // The receiver sends an update that skips one it never sent: the room asks for it.
    const own = docOfClient(9);
    addNote(own, 'first');
    const vector = Y.encodeStateVector(own);
    addNote(own, 'second');
    room.receive(receiver.ws, updateFrame(Y.encodeStateAsUpdate(own, vector)));
    await room.drained();
    expect(count(events, 'update_resync')).toBe(1);
    const from = receiver.received.length;

    await resume(receiver, events);
    const types = receiver.received.slice(from).map((d) => decodeFrame(d)?.type);
    expect(types).toContain('sync-step1');
  });

  it('closes a behind socket whose queue makes no progress for the stall time, and not one still draining', async () => {
    const { events, room } = await setup({ behindStallMs: 400 });
    const stuck = await synced(room);
    const draining = await synced(room);
    const writer = await sender(room);
    stuck.socket.reading = false;
    draining.socket.reading = false;
    await writer.send(notes(docOfClient(7), 30, 2_000));
    expect(count(events, 'ws_behind')).toBe(2);

    const started = performance.now();
    const trickle = setInterval(() => (draining.socket.bufferedAmount -= 1), 100);
    try {
      await vi.waitFor(() => expect(stuck.closes).toEqual([SyncCloseCode.slowConsumer]), {
        timeout: 3_000,
      });
      expect(performance.now() - started).toBeGreaterThanOrEqual(350);
      expect(events).toContainEqual(
        expect.objectContaining({ event: 'ws_slow_consumer', reason: 'stalled' }),
      );
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(draining.closes).toEqual([]);
    } finally {
      clearInterval(trickle);
    }
    // Once it stops draining, it is stuck too.
    await vi.waitFor(() => expect(draining.closes).toEqual([SyncCloseCode.slowConsumer]), {
      timeout: 3_000,
    });
    expect(room['behindCheck']).toBeUndefined();
  });

  it(`shares the full-board budget: past ${STEP1_ANSWERS_PER_MINUTE} catch-ups a minute it is closed as before`, async () => {
    const { events, room } = await setup();
    const receiver = await synced(room);
    const writer = await sender(room);
    const doc = docOfClient(7);
    for (let n = 1; n <= STEP1_ANSWERS_PER_MINUTE; n++) {
      receiver.socket.reading = false;
      await writer.send(notes(doc, 12, 2_000));
      expect(count(events, 'ws_behind')).toBe(n);
      await resume(receiver, events, n);
    }
    receiver.socket.reading = false;
    await writer.send(notes(doc, 12, 2_000));

    expect(receiver.closes).toEqual([SyncCloseCode.slowConsumer]);
    expect(events).toContainEqual(
      expect.objectContaining({ event: 'ws_slow_consumer', reason: 'budget' }),
    );
  });

  it('sends no step 2 to a socket that fell behind while its step 1 waited on a reload', async () => {
    const { store, board, bus, events, room } = await setup();
    const receiver = await synced(room);
    const doc = docOfClient(7);
    const updates = notes(doc, 30, 2_000);
    // Another instance stored these before publishing them (ADR-003).
    await store.append(board.id, updates, 'there');
    const isStep2 = (data: Uint8Array) => data[0] === 0 && data[1] === 1;
    expect(receiver.received.filter(isStep2)).toHaveLength(1);

    // A second step 1 (a modified client): it waits for the reload the room starts here.
    room['invalidate']();
    room.receive(receiver.ws, syncStep1Frame(Y.encodeStateVector(new Y.Doc())));
    // Meanwhile the link stops reading, and the published updates put it behind.
    receiver.socket.reading = false;
    for (const update of updates) {
      void bus.publish(boardChannel(board.id), { origin: 'there', data: updateFrame(update) });
    }
    expect(count(events, 'ws_behind')).toBe(1);
    const sentWhileBehind = receiver.received.length;
    await room.ready();
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(receiver.received.length).toBe(sentWhileBehind);
    expect(receiver.received.filter(isStep2)).toHaveLength(1);
    await resume(receiver, events);
    expect(objectsOf(docOf(receiver.received))).toBe(objectsOf(doc));
    expect(receiver.closes).toEqual([]);
  });

  it('refuses a sync step 1 from a behind socket (4429), like one while a step 2 drains', async () => {
    const { events, room } = await setup();
    const receiver = await synced(room);
    const writer = await sender(room);
    receiver.socket.reading = false;
    await writer.send(notes(docOfClient(7), 30, 2_000));
    expect(count(events, 'ws_behind')).toBe(1);

    room.receive(receiver.ws, syncStep1Frame(Y.encodeStateVector(new Y.Doc())));
    await vi.waitFor(() => expect(receiver.closes).toEqual([SyncCloseCode.rateLimited]));
  });

  it('still closes a socket the cap behind before it was sent the board', async () => {
    const { events, room } = await setup();
    const joiner = slowSocket();
    await room.join(joiner.ws);
    const writer = await sender(room);
    joiner.socket.reading = false;

    await writer.send(notes(docOfClient(7), 30, 2_000));

    expect(joiner.closes).toEqual([SyncCloseCode.slowConsumer]);
    expect(count(events, 'ws_behind')).toBe(0);
    expect(events).toContainEqual(
      expect.objectContaining({ event: 'ws_slow_consumer', reason: 'cap' }),
    );
  });

  it('closes a behind socket a frame it can read nothing from would have gone to', async () => {
    const { events, room } = await setup();
    const receiver = await synced(room);
    const writer = await sender(room);
    receiver.socket.reading = false;
    await writer.send(notes(docOfClient(7), 30, 2_000));

    room['send'](receiver.ws, updateFrame(Uint8Array.of(9, 9, 9)));

    expect(receiver.closes).toEqual([SyncCloseCode.slowConsumer]);
    expect(events).toContainEqual(
      expect.objectContaining({ event: 'ws_slow_consumer', reason: 'unreadable' }),
    );
    expect(room['behind'].size).toBe(0);
  });

  it('forgets a behind socket that leaves, and stops its drain check; closing the room stops it too', async () => {
    const { events, room } = await setup();
    const a = await synced(room);
    const b = await synced(room);
    const writer = await sender(room);
    a.socket.reading = false;
    b.socket.reading = false;
    await writer.send(notes(docOfClient(7), 30, 2_000));
    expect(count(events, 'ws_behind')).toBe(2);

    a.socket.readyState = 3;
    room.leave(a.ws);
    expect(room['behindCheck']).toBeDefined();
    expect(room['behind'].has(a.ws)).toBe(false);
    room.leave(b.ws);
    expect(room['behindCheck']).toBeUndefined();

    const c = await synced(room);
    c.socket.reading = false;
    await writer.send(notes(docOfClient(8), 30, 2_000));
    expect(room['behindCheck']).toBeDefined();
    await room.close();
    rooms = [];
    expect(room['behindCheck']).toBeUndefined();
  });

  it('forgets a behind socket that closed before its catch-up', async () => {
    const { events, room } = await setup();
    const receiver = await synced(room);
    const writer = await sender(room);
    receiver.socket.reading = false;
    await writer.send(notes(docOfClient(7), 30, 2_000));
    receiver.socket.readyState = 3;
    receiver.socket.bufferedAmount = 0;

    await vi.waitFor(() => expect(room['behind'].size).toBe(0));
    expect(count(events, 'ws_caught_up')).toBe(0);
    expect(room['behindCheck']).toBeUndefined();
  });

  /**
   * Every op the canvas makes (create, a prop replaced 1–4 times in a row, delete, text
   * edit and replace), by 1–3 Yjs clients, arriving from a local socket or another
   * instance in any order, on objects the server held before the receiver synced and
   * on new ones, with the room's doc sometimes reloaded mid-way. However the skipped
   * updates mix, the receiver ends with the room's board.
   */
  it('catches up on any mix of skipped updates (150 seeds)', async () => {
    for (let seed = 1; seed <= 150; seed++) {
      const gen = prng.create(seed);
      const base = docOfClient(1);
      const held = addNotes(base, [5, 5, 5]);
      const { store, board, bus, events, room } = await setup({ maxBufferedBytes: 2 * KB }, base);
      const receiver = await synced(room);
      const local = await sender(room);
      const writers = Array.from({ length: prng.int32(gen, 1, 3) }, (_, i) => {
        const doc = docOfClient(10 + i);
        Y.applyUpdate(doc, Y.encodeStateAsUpdate(base));
        return { doc, viaBus: prng.bool(gen), ids: [...held] };
      });
      const deliver = async (viaBus: boolean, updates: Uint8Array[]) => {
        if (!viaBus) return local.send(updates);
        // Another instance stores each update before it publishes it (ADR-003).
        await store.append(board.id, updates, 'there');
        for (const update of updates) {
          await bus.publish(boardChannel(board.id), { origin: 'there', data: updateFrame(update) });
        }
      };
      const stallAt = prng.int32(gen, 0, 3);
      const ops = prng.int32(gen, 4, 12);
      for (let n = 0; n < ops; n++) {
        if (n === stallAt) receiver.socket.reading = false;
        if (prng.int32(gen, 0, 9) === 0) room['invalidate']();
        const writer = prng.oneOf(gen, writers);
        const { doc, ids } = writer;
        const id = ids.length > 0 ? prng.oneOf(gen, ids) : null;
        const op = prng.int32(gen, 0, 4);
        const updates = updatesOf(doc, () => {
          if (op === 0 || !id) {
            ids.push(addNote(doc, 'n'.repeat(prng.int32(gen, 0, 1_500))));
          } else if (op === 1) {
            for (let k = prng.int32(gen, 1, 4); k > 0; k--) {
              updateObject(doc, id, { x: prng.int32(gen, 0, 5_000) });
            }
          } else if (op === 2) {
            deleteObjects(doc, [id]);
            ids.splice(ids.indexOf(id), 1);
          } else {
            const text = getObjectText(doc, id);
            if (!text) return;
            doc.transact(() => {
              if (op === 4) text.delete(0, text.length);
              text.insert(0, `edit ${n}`);
            });
          }
        });
        await deliver(writer.viaBus, updates);
      }
      // Something the receiver can't have had queued yet: it is behind by now.
      const last = prng.oneOf(gen, writers);
      await deliver(last.viaBus, notes(last.doc, 4, 1_000));
      await room.drained();
      expect(count(events, 'ws_behind'), `seed ${seed}`).toBe(1);

      await resume(receiver, events);
      const live = await room.ready();
      const merged = Y.mergeUpdates(writers.map(({ doc }) => Y.encodeStateAsUpdate(doc)));
      const expected = new Y.Doc();
      Y.applyUpdate(expected, merged);
      expect(objectsOf(docOf(receiver.received)), `seed ${seed}`).toBe(objectsOf(live));
      expect(objectsOf(live), `seed ${seed}`).toBe(objectsOf(expected));
      expect(receiver.closes, `seed ${seed}`).toEqual([]);
      await room.close();
      rooms = [];
    }
  }, 60_000);

  it('catches up on an update that only deletes', async () => {
    const base = docOfClient(1);
    const [id = ''] = addNotes(base, [5]);
    const { events, room } = await setup({}, base);
    const receiver = await synced(room);
    const writer = await sender(room);
    const doc = docOfClient(7);
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(base));
    // Fill the queue with presence only, then skip a deletion: no clocks to note.
    receiver.socket.reading = false;
    for (let i = 0; i < 80; i++)
      room.receive(writer.ws, presence(600, i + 1, { pad: 'p'.repeat(300) }));
    expect(count(events, 'ws_behind')).toBe(1);
    await writer.send(updatesOf(doc, () => deleteObjects(doc, [id])));
    expect(getObjectsMap(await room.ready()).has(id)).toBe(false);

    await resume(receiver, events);
    expect(getObjectsMap(docOf(receiver.received)).has(id)).toBe(false);
  });
});
