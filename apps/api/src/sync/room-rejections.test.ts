import { MAX_TEXT_LENGTH, SyncCloseCode } from '@nook/shared';
import { addNotes, docOfClient } from '@nook/shared/test-fixtures';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type WebSocket from 'ws';
import * as Y from 'yjs';
import { addNote, noteTexts } from '../test/board';
import { MemoryStore } from '../test/memory-store';
import { createMemoryBus, type Bus, type BusMessage } from './bus';
import { BUS_SUBSCRIBE_RETRY } from './bus-link';
import { WELCOME_INTERVAL_MS } from './gateway';
import { HELLO_FRAME, RELOAD_FRAME } from './peers';
import { decodeFrame, syncStep1Frame, updateFrame } from './protocol';
import { boardChannel, Room, type RoomContext } from './room';

/**
 * Work the room starts and nobody awaits (a PUBLISH, a reload, a compaction, a catch-up,
 * a sync step 1 answer) must never end in an unhandled rejection in the gateway process,
 * even when a handler at the end of its chain throws: a log sink, or a catch-up (#221).
 */

const KB = 1024;
const PEER = 'peer-1';

/** A socket that records what it is sent; `failing` makes `send` throw. */
function fakeSocket() {
  const received: Uint8Array[] = [];
  const closes: number[] = [];
  const socket = {
    OPEN: 1,
    readyState: 1,
    bufferedAmount: 0,
    reading: true,
    failing: false,
    send(data: Uint8Array) {
      if (socket.failing) throw new Error('socket send broke');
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
type Fake = ReturnType<typeof fakeSocket>;

/** The note texts the doc updates a socket was sent add up to. */
function textsOf(received: Uint8Array[]): string[] {
  const doc = new Y.Doc();
  for (const data of received) {
    const frame = decodeFrame(data);
    if (frame?.type === 'doc-update') Y.applyUpdate(doc, frame.update);
  }
  return noteTexts(doc);
}

/** One update that adds a note with `text`, from `doc`'s client. */
function noteUpdate(doc: Y.Doc, text: string): Uint8Array {
  const updates: Uint8Array[] = [];
  const capture = (update: Uint8Array) => updates.push(update);
  doc.on('update', capture);
  addNote(doc, text);
  doc.off('update', capture);
  return Y.mergeUpdates(updates);
}

/** Lets Node run its unhandled-rejection check, which follows the microtask queue. */
const settle = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

describe('Room: background work never rejects unhandled (#221)', () => {
  let rooms: Room[] = [];
  let unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);

  beforeEach(() => {
    unhandled = [];
    process.on('unhandledRejection', onUnhandled);
  });

  afterEach(async () => {
    await Promise.all(rooms.map((room) => room.close()));
    rooms = [];
    process.off('unhandledRejection', onUnhandled);
  });

  /**
   * A room on a memory bus whose PUBLISH can be made to fail, with a log sink that
   * throws on every event named in `throwsOn`, and a peer instance listening.
   */
  async function setup(options: Partial<RoomContext> = {}, { peer = false } = {}) {
    const store = new MemoryStore();
    const board = store.addBoard('room');
    const inner = createMemoryBus();
    const control = { failPublish: false };
    const bus: Bus = {
      subscribe: (channel, handler, onResubscribed) =>
        inner.subscribe(channel, handler, onResubscribed),
      publish: async (channel, message) => {
        if (control.failPublish) throw new Error('publish failed');
        return inner.publish(channel, message);
      },
      close: () => inner.close(),
    };
    const channel = boardChannel(board.id);
    /** What the peer instance received from this one. */
    const peerGot: BusMessage[] = [];
    /** A peer instance starts listening on the board. */
    const joinPeer = () => inner.subscribe(channel, (message) => peerGot.push(message));
    if (peer) await joinPeer();
    const events: Record<string, unknown>[] = [];
    const throwsOn = new Set<string>();
    const room = new Room({
      board,
      store,
      bus,
      instanceId: 'here',
      log: (event) => {
        events.push(event);
        if (throwsOn.has(String(event.event))) throw new Error(`log sink broke on ${event.event}`);
      },
      maxBufferedBytes: 64 * KB,
      behindStallMs: 25_000,
      compactAfter: 10_000,
      compactAfterBytes: 64 * 1024 * 1024,
      reloadIntervalMs: 0,
      waitUntil: () => undefined,
      peerReplyTimeoutMs: 20,
      aloneProbeMs: 0,
      awarenessPublishMs: 0,
      recoverRetryMs: 60_000,
      maxCatchUpBytes: 1024 * 1024,
      busRetry: BUS_SUBSCRIBE_RETRY,
      welcomeIntervalMs: WELCOME_INTERVAL_MS,
      ...options,
    });
    rooms.push(room);
    await room.subscription;
    /** A frame from the peer instance, as the bus delivers it to this room. */
    const fromPeer = (data: Uint8Array) => inner.publish(channel, { origin: PEER, data });
    return { store, board, room, events, throwsOn, control, peerGot, fromPeer, joinPeer };
  }

  /** A socket that joined and was sent the board. */
  async function synced(room: Room): Promise<Fake> {
    const fake = fakeSocket();
    await room.join(fake.ws);
    room.receive(fake.ws, syncStep1Frame(Y.encodeStateVector(new Y.Doc())));
    await vi.waitFor(() =>
      expect(fake.received.some((d) => decodeFrame(d)?.type === 'doc-update')).toBe(true),
    );
    return fake;
  }

  type Setup = Awaited<ReturnType<typeof setup>>;

  /**
   * The room still relays: a new update from a fresh sender is stored, sent to `to`
   * and, with a peer listening, published to it.
   */
  async function stillRelays({ room, store, board, peerGot }: Setup, to: Fake, text: string) {
    const sender = fakeSocket();
    await room.join(sender.ws);
    const published = peerGot.length;
    room.receive(sender.ws, updateFrame(noteUpdate(docOfClient(901), text)));
    await room.drained();
    await vi.waitFor(() => expect(textsOf(to.received)).toContain(text));
    expect(noteTexts(store.docOf(board.id))).toContain(text);
    expect(sender.closes).toEqual([]);
    return peerGot.length - published;
  }

  const count = (events: Record<string, unknown>[], name: string) =>
    events.filter((e) => e.event === name).length;

  /** The note texts of the doc updates a peer instance was published. */
  const peerTexts = (peerGot: BusMessage[]) => textsOf(peerGot.map(({ data }) => data));

  /**
   * Updates noted as missed still reach a peer that shows up later: the room catches it
   * up from them.
   */
  async function peerCaughtUp({ joinPeer, fromPeer, peerGot }: Setup, text: string) {
    await joinPeer();
    await fromPeer(HELLO_FRAME);
    await vi.waitFor(() => expect(peerTexts(peerGot)).toContain(text));
  }

  describe('publishNow', () => {
    it('catches a log sink that throws in the failure handler, logs update_fail, and keeps relaying', async () => {
      const setupResult = await setup();
      const { room, events, throwsOn, control } = setupResult;
      const receiver = await synced(room);
      const writer = fakeSocket();
      await room.join(writer.ws);
      control.failPublish = true;
      throwsOn.add('bus_publish_fail');

      room.receive(writer.ws, updateFrame(noteUpdate(docOfClient(7), 'during')));
      await room.drained();
      await vi.waitFor(() => expect(count(events, 'bus_publish_fail')).toBe(1));
      await settle();

      expect(unhandled).toEqual([]);
      expect(events.find((e) => e.event === 'update_fail')).toMatchObject({
        error: 'log sink broke on bus_publish_fail',
      });
      expect(textsOf(receiver.received)).toEqual(['during']);

      control.failPublish = false;
      throwsOn.clear();
      await stillRelays(setupResult, receiver, 'after');
      // The update whose PUBLISH failed was noted as missed before the sink threw.
      await peerCaughtUp(setupResult, 'during');
      await settle();
      expect(unhandled).toEqual([]);
    });

    it('catches a catch-up that throws in the success handler, logs update_fail, and keeps relaying', async () => {
      const setupResult = await setup();
      const { room, events } = setupResult;
      const receiver = await synced(room);
      const writer = fakeSocket();
      await room.join(writer.ws);
      // Alone on the bus, every PUBLISH reaches only this instance: the update is noted as
      // missed, and the success handler asks for a catch-up.
      const catchUp = vi
        .spyOn(room as unknown as { catchUpPeers: () => void }, 'catchUpPeers')
        .mockImplementation(() => {
          throw new Error('catch-up broke');
        });

      room.receive(writer.ws, updateFrame(noteUpdate(docOfClient(7), 'during')));
      await room.drained();
      await vi.waitFor(() => expect(catchUp).toHaveBeenCalled());
      await settle();

      expect(unhandled).toEqual([]);
      expect(events.find((e) => e.event === 'update_fail')).toMatchObject({
        error: 'catch-up broke',
      });

      catchUp.mockRestore();
      await stillRelays(setupResult, receiver, 'after');
      await peerCaughtUp(setupResult, 'during');
      await settle();
      expect(unhandled).toEqual([]);
    });

    it('catches a log sink that throws on everything at the end of the chain', async () => {
      const setupResult = await setup();
      const { room, throwsOn, control } = setupResult;
      const receiver = await synced(room);
      const writer = fakeSocket();
      await room.join(writer.ws);
      control.failPublish = true;
      throwsOn.add('bus_publish_fail').add('update_fail');

      room.receive(writer.ws, updateFrame(noteUpdate(docOfClient(7), 'during')));
      await room.drained();
      await settle();

      expect(unhandled).toEqual([]);
      control.failPublish = false;
      throwsOn.clear();
      await stillRelays(setupResult, receiver, 'after');
      await peerCaughtUp(setupResult, 'during');
    });
  });

  /**
   * Every batch of 1-4 updates, each a valid one from a sender of its own (V) or one
   * that fails validation (X), so each X flushes the Vs before it mid-batch and the Vs
   * after the last X go in the final persist. Every append fails, and the log sink
   * either works or throws on persist_fail: either way every V's sender is closed, so
   * its client resends on reconnect (#222).
   */
  describe('persist: a failed append closes every sender it did not store (#222)', () => {
    const batches: string[] = [];
    for (let length = 1; length <= 4; length++) {
      for (let bits = 0; bits < 2 ** length; bits++) {
        batches.push([...Array(length).keys()].map((i) => ((bits >> i) & 1 ? 'X' : 'V')).join(''));
      }
    }
    const cases = batches
      .filter((batch) => batch.includes('V'))
      .flatMap((batch) => [false, true].map((logThrows) => ({ batch, logThrows })));

    it.each(cases)(
      'batch $batch, log sink throws on persist_fail: $logThrows',
      async ({ batch, logThrows }) => {
        const setupResult = await setup();
        const { room, store, board, throwsOn } = setupResult;
        const receiver = await synced(room);
        const senders = await Promise.all(
          [...batch].map(async (kind, i) => {
            const fake = fakeSocket();
            await room.join(fake.ws);
            const doc = docOfClient(100 + i);
            if (kind === 'X') doc.getMap('evil').set('x', 1);
            const update = kind === 'X' ? Y.encodeStateAsUpdate(doc) : noteUpdate(doc, `v${i}`);
            return { kind, fake, update, text: `v${i}` };
          }),
        );
        store.failAppends = new Error('append failed');
        if (logThrows) throwsOn.add('persist_fail');

        // Received together, so they are taken as one batch.
        for (const { fake, update } of senders) room.receive(fake.ws, updateFrame(update));
        await room.drained();
        await settle();

        expect(unhandled).toEqual([]);
        for (const { kind, fake } of senders) {
          expect(fake.closes[0]).toBe(
            kind === 'V' ? SyncCloseCode.persistFailed : SyncCloseCode.updateRejected,
          );
        }

        // Each V's client reconnects and resends: the reloaded doc lacks it, so it is stored.
        store.failAppends = null;
        throwsOn.clear();
        const valid = senders.filter(({ kind }) => kind === 'V');
        for (const { update } of valid) {
          const again = fakeSocket();
          await room.join(again.ws);
          room.receive(again.ws, updateFrame(update));
        }
        await room.drained();
        expect(noteTexts(store.docOf(board.id))).toEqual(valid.map(({ text }) => text).sort());
        await stillRelays(setupResult, receiver, 'after');
        expect(unhandled).toEqual([]);
      },
    );
  });

  it('reloadAfter: a failing broadcast and a log sink that throws on update_fail close the sockets, which re-sync', async () => {
    const setupResult = await setup();
    const { room, store, board, throwsOn } = setupResult;
    const receiver = await synced(room);
    const writer = fakeSocket();
    await room.join(writer.ws);
    // Another instance stored an update this room hasn't seen: the reload sends it on.
    await store.append(board.id, [noteUpdate(docOfClient(55), 'elsewhere')], PEER);
    store.failAppends = new Error('append failed');
    receiver.socket.failing = true;
    throwsOn.add('update_fail');

    room.receive(writer.ws, updateFrame(noteUpdate(docOfClient(7), 'lost')));
    await room.drained();
    await vi.waitFor(() => expect(store.loads).toBe(2));
    await settle();

    expect(unhandled).toEqual([]);
    // It may have missed 'elsewhere': closed, so its client re-syncs.
    expect(receiver.closes).toEqual([SyncCloseCode.persistFailed]);

    store.failAppends = null;
    throwsOn.clear();
    const fresh = await synced(room);
    expect(textsOf(fresh.received)).toEqual(['elsewhere']);
    await stillRelays(setupResult, fresh, 'after');
  });

  it('reloadAfter: a broadcast that fails between pieces (#235) closes the sockets, which re-sync to the whole board', async () => {
    const setupResult = await setup({ maxBufferedBytes: 8 * 1024 * KB });
    const { room, store, board } = setupResult;
    const receiver = await synced(room);
    const writer = fakeSocket();
    await room.join(writer.ws);
    // Another instance stored about 3 MB this room hasn't seen: the reload sends it in pieces.
    const elsewhere = docOfClient(55);
    addNotes(elsewhere, new Array<number>(300).fill(MAX_TEXT_LENGTH));
    await store.append(board.id, [Y.encodeStateAsUpdate(elsewhere)], PEER);
    const send = receiver.socket.send.bind(receiver.socket);
    let sent = 0;
    receiver.socket.send = (data: Uint8Array) => {
      // The first piece goes; the second breaks the socket.
      if (data.byteLength > 100 * KB && ++sent === 2) throw new Error('socket send broke');
      send(data);
    };

    // An update that fails validation drops the live doc, which is reloaded.
    const rogue = docOfClient(7);
    rogue.getMap('evil').set('x', 1);
    room.receive(writer.ws, updateFrame(Y.encodeStateAsUpdate(rogue)));
    await room.drained();
    await vi.waitFor(() => expect(store.loads).toBe(2));
    await settle();

    expect(sent).toBe(2);
    expect(unhandled).toEqual([]);
    // It got part of what the reload brought: closed, so its client re-syncs.
    expect(receiver.closes).toEqual([SyncCloseCode.persistFailed]);
    const fresh = await synced(room);
    expect(textsOf(fresh.received)).toHaveLength(300);
    await stillRelays(setupResult, fresh, 'after');
  });

  describe('recoverFromStore', () => {
    it('a log sink that throws on bus_resync: the sockets still get what the reload brought', async () => {
      const setupResult = await setup({}, { peer: true });
      const { room, store, board, events, throwsOn, fromPeer } = setupResult;
      const receiver = await synced(room);
      await store.append(board.id, [noteUpdate(docOfClient(55), 'elsewhere')], PEER);
      throwsOn.add('bus_resync').add('bus_resync_fail');

      await fromPeer(RELOAD_FRAME);
      await vi.waitFor(() => expect(count(events, 'bus_resync')).toBe(1));
      await settle();

      expect(unhandled).toEqual([]);
      expect(textsOf(receiver.received)).toEqual(['elsewhere']);
      expect(receiver.closes).toEqual([]);
      await expect(room.drained()).resolves.toBeUndefined();

      throwsOn.clear();
      expect(await stillRelays(setupResult, receiver, 'after')).toBe(1);
    });

    it('a failing broadcast and a log sink that throws on bus_resync_fail close the sockets, which re-sync', async () => {
      const setupResult = await setup({}, { peer: true });
      const { room, store, board, events, throwsOn, fromPeer } = setupResult;
      const receiver = await synced(room);
      await store.append(board.id, [noteUpdate(docOfClient(55), 'elsewhere')], PEER);
      receiver.socket.failing = true;
      throwsOn.add('bus_resync_fail');

      await fromPeer(RELOAD_FRAME);
      await vi.waitFor(() => expect(count(events, 'bus_resync_fail')).toBe(1));
      await settle();

      expect(unhandled).toEqual([]);
      expect(receiver.closes).toEqual([SyncCloseCode.persistFailed]);
      await expect(room.drained()).resolves.toBeUndefined();

      throwsOn.clear();
      const fresh = await synced(room);
      expect(textsOf(fresh.received)).toEqual(['elsewhere']);
      expect(await stillRelays(setupResult, fresh, 'after')).toBe(1);
    });

    it('a failed load and a log sink that throws on bus_resync_fail still schedule the retry', async () => {
      const setupResult = await setup({ recoverRetryMs: 30 }, { peer: true });
      const { room, store, board, events, throwsOn, fromPeer } = setupResult;
      const receiver = await synced(room);
      await store.append(board.id, [noteUpdate(docOfClient(55), 'elsewhere')], PEER);
      const load = vi.spyOn(store, 'load').mockRejectedValueOnce(new Error('load failed'));
      throwsOn.add('bus_resync_fail');

      await fromPeer(RELOAD_FRAME);
      await vi.waitFor(() => expect(count(events, 'bus_resync_fail')).toBeGreaterThan(0));
      await settle();
      expect(unhandled).toEqual([]);

      // The retry loads again and brings the sockets what they missed.
      await vi.waitFor(() => expect(count(events, 'bus_resync')).toBe(1));
      expect(load).toHaveBeenCalledTimes(2);
      expect(textsOf(receiver.received)).toEqual(['elsewhere']);

      throwsOn.clear();
      await stillRelays(setupResult, receiver, 'after');
    });
  });

  it('catchUpPeers: a log sink that throws on catch_up_reload and catch_up_fail; the updates wait for the next catch-up', async () => {
    // Every catch-up is oversized, so it goes out as a reload frame, which is logged.
    const setupResult = await setup({ maxCatchUpBytes: 0 });
    const { room, events, throwsOn, fromPeer, joinPeer, peerGot } = setupResult;
    const receiver = await synced(room);
    const writer = fakeSocket();
    await room.join(writer.ws);
    // Alone on the bus, so the update waits as missed.
    room.receive(writer.ws, updateFrame(noteUpdate(docOfClient(7), 'missed')));
    await room.drained();
    throwsOn.add('catch_up_reload').add('catch_up_fail');

    // A peer shows up: the room catches it up, and the sink throws before it publishes.
    await joinPeer();
    await fromPeer(HELLO_FRAME);
    // The welcome's PUBLISH tries the catch-up again, and the sink throws again.
    await vi.waitFor(() => expect(count(events, 'catch_up_fail')).toBeGreaterThan(0));
    await settle();

    expect(unhandled).toEqual([]);
    await expect(room.drained()).resolves.toBeUndefined();
    const reloads = () =>
      peerGot.filter(({ data }) => data.length === 1 && data[0] === RELOAD_FRAME[0]);
    expect(reloads()).toEqual([]);

    // The next PUBLISH that reaches the peer finds the update still missed and catches it up.
    throwsOn.clear();
    await stillRelays(setupResult, receiver, 'after');
    await vi.waitFor(() => expect(reloads().length).toBe(1));
  });

  it('compact: a failing compaction and a log sink that throws on compact_fail', async () => {
    const setupResult = await setup({ compactAfter: 1 });
    const { room, store, events, throwsOn } = setupResult;
    const receiver = await synced(room);
    const writer = fakeSocket();
    await room.join(writer.ws);
    const compact = vi.spyOn(store, 'compact').mockRejectedValue(new Error('compact failed'));
    throwsOn.add('compact_fail');

    room.receive(writer.ws, updateFrame(noteUpdate(docOfClient(7), 'during')));
    await room.drained();
    await vi.waitFor(() => expect(count(events, 'compact_fail')).toBe(1));
    await settle();

    expect(unhandled).toEqual([]);

    // The compaction ended: the next update starts another.
    compact.mockRestore();
    throwsOn.clear();
    await stillRelays(setupResult, receiver, 'after');
    await vi.waitFor(() => expect(count(events, 'compact')).toBe(1));
  });

  it('answerSyncStep1: a log sink that throws on ws_rate_limited closes the socket, which re-syncs', async () => {
    const setupResult = await setup();
    const { room, events, throwsOn } = setupResult;
    const receiver = await synced(room);
    const asker = fakeSocket();
    await room.join(asker.ws);
    throwsOn.add('ws_rate_limited');

    // The second asks while the first answer is in flight, and is refused.
    const step1 = syncStep1Frame(Y.encodeStateVector(new Y.Doc()));
    room.receive(asker.ws, step1);
    room.receive(asker.ws, step1);
    await vi.waitFor(() => expect(count(events, 'ws_rate_limited')).toBe(1));
    await settle();

    expect(unhandled).toEqual([]);
    expect(count(events, 'update_fail')).toBe(1);
    expect(asker.closes).toEqual([SyncCloseCode.persistFailed]);

    throwsOn.clear();
    await stillRelays(setupResult, receiver, 'after');
  });

  it('catchUp: a log sink that throws on ws_caught_up closes the socket, which re-syncs', async () => {
    const setupResult = await setup({ maxBufferedBytes: 16 * KB });
    const { room, events, throwsOn } = setupResult;
    const receiver = await synced(room);
    const writer = fakeSocket();
    await room.join(writer.ws);
    const doc = docOfClient(7);
    receiver.socket.reading = false;
    for (let i = 0; i < 30; i++) {
      room.receive(writer.ws, updateFrame(noteUpdate(doc, `${i}`.padEnd(2_000, 'x'))));
    }
    await room.drained();
    expect(count(events, 'ws_behind')).toBe(1);
    throwsOn.add('ws_caught_up');

    receiver.socket.reading = true;
    receiver.socket.bufferedAmount = 0;
    await vi.waitFor(() => expect(count(events, 'ws_caught_up')).toBe(1));
    await settle();

    expect(unhandled).toEqual([]);
    expect(count(events, 'update_fail')).toBe(1);
    expect(receiver.closes).toEqual([SyncCloseCode.persistFailed]);

    throwsOn.clear();
    await stillRelays(setupResult, await synced(room), 'after');
  });

  it('join: a socket whose first send throws is closed, and re-syncs', async () => {
    const setupResult = await setup();
    const { room, events } = setupResult;
    const receiver = await synced(room);
    const broken = fakeSocket();
    broken.socket.failing = true;

    // The gateway doesn't wait for a join.
    void room.join(broken.ws);
    await settle();

    expect(unhandled).toEqual([]);
    expect(events.find((e) => e.event === 'update_fail')).toMatchObject({
      error: 'socket send broke',
    });
    expect(broken.closes).toEqual([SyncCloseCode.persistFailed]);
    await stillRelays(setupResult, receiver, 'after');
  });

  it('onResubscribed: a log sink that throws on bus_resubscribed, called from a bus promise chain', async () => {
    let resubscribed: (() => void) | undefined;
    const inner = createMemoryBus();
    const bus: Bus = {
      subscribe: (channel, handler, onResubscribed) => {
        resubscribed = onResubscribed;
        return inner.subscribe(channel, handler);
      },
      publish: (channel, message) => inner.publish(channel, message),
      close: () => inner.close(),
    };
    const setupResult = await setup({ bus });
    const { room, store, events, throwsOn } = setupResult;
    const receiver = await synced(room);
    throwsOn.add('bus_resubscribed');

    // As the Redis bus runs it: in the success handler of its SUBSCRIBE (bus.ts).
    void Promise.resolve().then(() => resubscribed?.());
    await settle();

    expect(unhandled).toEqual([]);
    // The room recovers regardless.
    await vi.waitFor(() => expect(count(events, 'bus_resync')).toBe(1));
    expect(store.loads).toBe(2);
    throwsOn.clear();
    await stillRelays(setupResult, receiver, 'after');
  });
});
