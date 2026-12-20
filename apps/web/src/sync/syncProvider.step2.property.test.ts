import { SyncCloseCode } from '@nook/shared';
import { docOfClient } from '@nook/shared/test-fixtures';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import * as prng from 'lib0/prng';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Awareness } from 'y-protocols/awareness';
import * as syncProtocol from 'y-protocols/sync';
import * as Y from 'yjs';
import { RECONNECT_MAX_MS } from './backoff';
import { applySent, FakeEnvironment, FakeSocket, syncFrame } from './fakeSync';
import { SyncProvider, type SyncReset } from './syncProvider';

/**
 * Generated boards and step 2s damaged every way bytes can be (issue 224): whatever
 * arrives, the provider says Live, or hands over a fetched doc, only once its doc holds
 * everything the gateway's step 1 said it has; otherwise it drops the socket, and an
 * update Yjs can't read never touches the doc. Others' writes landing between the
 * gateway's step 1 and its step 2, relayed before or after it, never stop an intact step 2
 * from counting.
 */

const SEEDS = 480;
const DAMAGE = ['intact', 'prefix', 'flip', 'insert', 'garbage', 'foreign'] as const;
type Damage = (typeof DAMAGE)[number];

/**
 * A board written by 1–3 clients: sets, each key replaced 1–4 times, and deletes. With
 * it, the board's state after a random number of those writes, for a client that has it.
 */
function generatedBoard(gen: prng.PRNG, firstClient = 0): { server: Y.Doc; earlier: Uint8Array } {
  const server = new Y.Doc();
  const states: Uint8Array[] = [Y.encodeStateAsUpdate(server)];
  const writers = Array.from({ length: prng.int32(gen, 1, 3) }, (_, i) =>
    docOfClient(firstClient + i + 1),
  );
  for (let op = prng.int32(gen, 1, 8); op > 0; op -= 1) {
    const writer = prng.oneOf(gen, writers);
    Y.applyUpdate(writer, Y.encodeStateAsUpdate(server));
    const before = Y.encodeStateVector(writer);
    const map = writer.getMap('board');
    const key = `k${prng.int32(gen, 0, 3)}`;
    if (map.has(key) && prng.bool(gen)) map.delete(key);
    else {
      for (let n = prng.int32(gen, 1, 4); n > 0; n -= 1) map.set(key, prng.word(gen, 0, 12));
    }
    Y.applyUpdate(server, Y.encodeStateAsUpdate(writer, before));
    states.push(Y.encodeStateAsUpdate(server));
  }
  return { server, earlier: prng.oneOf(gen, states) };
}

function damage(gen: prng.PRNG, kind: Damage, update: Uint8Array): Uint8Array {
  const at = prng.int32(gen, 0, Math.max(0, update.byteLength - 1));
  switch (kind) {
    case 'intact':
      return update;
    case 'prefix':
      return update.slice(0, at);
    case 'flip': {
      const flipped = update.slice();
      flipped[at] = (flipped[at] ?? 0) ^ prng.int32(gen, 1, 255);
      return flipped;
    }
    case 'insert':
      return Uint8Array.from([
        ...update.slice(0, at),
        prng.int32(gen, 0, 255),
        ...update.slice(at),
      ]);
    case 'garbage':
      return prng.uint8Array(gen, prng.int32(gen, 0, 48));
    case 'foreign': {
      // Another board, written by clients 11–13 so it never matches this one's.
      const other = generatedBoard(gen, 10).server;
      return prng.bool(gen)
        ? Y.encodeStateAsUpdate(other)
        : damage(gen, 'prefix', Y.encodeStateAsUpdate(other));
    }
  }
}

const step2Frame = (update: Uint8Array) =>
  syncFrame((e) => {
    encoding.writeVarUint(e, syncProtocol.messageYjsSyncStep2);
    encoding.writeVarUint8Array(e, update);
  });

/**
 * When a write by another participant, made between the gateway's step 1 and its step 2,
 * happens and reaches the client: in the gateway's doc before it answers and relayed
 * before the step 2 (`before`); in the doc before it answers but relayed after the step 2,
 * as a write fanned out from another instance can be (`late`); or after it answered, so
 * only relayed after the step 2 (`after`).
 */
const TIMINGS = ['before', 'late', 'after'] as const;
type Timing = (typeof TIMINGS)[number];

/**
 * A write to the gateway's doc, one key set or replaced, by one of the board's writers
 * (clients 1–3, whose clocks the step 1 named) or by a newcomer (`newcomer`). Returns
 * its update.
 */
function remoteWrite(gen: prng.PRNG, server: Y.Doc, newcomer: number): Uint8Array {
  const writer = new Y.Doc();
  Y.applyUpdate(writer, Y.encodeStateAsUpdate(server));
  // Set after the load: Yjs gives a doc a new id when a load brings structs of its own id.
  writer.clientID = prng.oneOf(gen, [1, 2, 3, newcomer]);
  const before = Y.encodeStateVector(writer);
  writer.getMap('board').set(`k${prng.int32(gen, 0, 5)}`, prng.word(gen, 0, 12));
  const update = Y.encodeStateAsUpdate(writer, before);
  Y.applyUpdate(server, update);
  writer.destroy();
  return update;
}

const updateFrame = (update: Uint8Array) => syncFrame((e) => syncProtocol.writeUpdate(e, update));

const decodes = (update: Uint8Array) => {
  try {
    Y.decodeUpdate(update);
    return true;
  } catch {
    return false;
  }
};

/** Whether `doc` holds every clock of the state vector `stateVector`. */
const covers = (doc: Y.Doc, stateVector: Uint8Array) =>
  [...Y.decodeStateVector(stateVector)].every(
    ([client, clock]) => Y.getState(doc.store, client) >= clock,
  );

describe('SyncProvider: generated step 2s, damaged (issue 224)', () => {
  let doc: Y.Doc;
  let awareness: Awareness;
  let sockets: FakeSocket[];
  let provider: SyncProvider;
  let resets: SyncReset[];
  let server: Y.Doc;
  const latest = () => {
    const socket = sockets.at(-1);
    if (!socket) throw new Error('no socket');
    return socket;
  };

  function start() {
    provider = new SyncProvider({
      url: 'ws://nook.test/api/sync/retro',
      doc,
      awareness,
      environment: new FakeEnvironment(),
      createSocket: (url) => {
        const socket = new FakeSocket(url);
        sockets.push(socket);
        return socket;
      },
      onReset: (reset) => resets.push(reset),
      random: () => 1,
    });
  }

  /** Opens the latest socket, sends the gateway's step 1, and returns the client's state. */
  function open() {
    const socket = latest();
    socket.open();
    const decoder = decoding.createDecoder(socket.sent[0] ?? new Uint8Array());
    decoding.readVarUint(decoder);
    decoding.readVarUint(decoder);
    const clientState = decoding.readVarUint8Array(decoder);
    socket.receive(syncFrame((e) => syncProtocol.writeSyncStep1(e, server)));
    return { socket, clientState };
  }

  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'],
    });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    sockets = [];
    resets = [];
  });

  afterEach(() => {
    provider.destroy();
    awareness.destroy();
    for (const reset of resets) reset.doc.destroy();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it(`never says Live or hands over without the gateway's state, over ${SEEDS} seeds`, () => {
    for (let seed = 1; seed <= SEEDS; seed += 1) {
      const gen = prng.create(seed);
      const board = generatedBoard(gen);
      server = board.server;
      doc = new Y.Doc();
      // Half the time the client holds part of the board already, so the step 2 is a diff.
      if (prng.bool(gen)) Y.applyUpdate(doc, board.earlier);
      awareness = new Awareness(doc);
      sockets = [];
      resets = [];
      const fetchPath = seed % 2 === 0;
      const kind = DAMAGE[Math.floor(seed / 2) % DAMAGE.length] as Damage;
      start();
      if (fetchPath) {
        const { socket, clientState } = open();
        socket.receive(step2Frame(Y.encodeStateAsUpdate(server, clientState)));
        applySent(socket, server);
        doc.getMap('local').set('refused', seed);
        socket.fireClose(SyncCloseCode.tooLarge);
      }
      const { socket, clientState } = open();
      const stepOneState = Y.encodeStateVector(server);
      // 0–4 writes by others (newcomers are clients 21–24) between its step 1 and step 2.
      const timings = Array.from({ length: prng.int32(gen, 0, 4) }, (): Timing =>
        prng.oneOf(gen, [...TIMINGS]),
      );
      const relayLater: Uint8Array[] = [];
      timings.forEach((timing, i) => {
        if (timing === 'after') return;
        const write = remoteWrite(gen, server, 21 + i);
        if (timing === 'before') socket.receive(updateFrame(write));
        else relayLater.push(write);
      });
      const answeredState = Y.encodeStateVector(server);
      // A client already holding the whole board is synced whatever else comes.
      const holdsAll = !fetchPath && covers(doc, stepOneState);
      const before = Y.encodeStateVector(doc);
      const update = damage(gen, kind, Y.encodeStateAsUpdate(server, clientState));
      socket.receive(step2Frame(update));
      timings.forEach((timing, i) => {
        if (timing === 'after') relayLater.push(remoteWrite(gen, server, 21 + i));
      });
      for (const write of relayLater) socket.receive(updateFrame(write));

      const accepted = fetchPath ? resets.length === 1 : provider.getStatus() === 'live';
      const context = `seed ${seed}, ${kind}, ${fetchPath ? 'fetch' : 'normal'}, writes ${timings.join(' ') || 'none'}`;
      if (kind === 'intact') expect(accepted, context).toBe(true);
      if (kind === 'foreign' && !holdsAll) expect(accepted, context).toBe(false);
      if (accepted) {
        const target = fetchPath ? (resets[0]?.doc ?? new Y.Doc()) : doc;
        expect(covers(target, stepOneState), context).toBe(true);
        // An intact step 2 also brings the writes the gateway had when it answered.
        if (kind === 'intact') expect(covers(target, answeredState), context).toBe(true);
      } else {
        expect(socket.closedWith, context).toBe(SyncCloseCode.invalidMessage);
        if (!decodes(update)) {
          expect(Y.encodeStateVector(doc), context).toEqual(before);
        }
        // The next handshake, undamaged, syncs.
        vi.advanceTimersByTime(RECONNECT_MAX_MS);
        const next = open();
        next.socket.receive(step2Frame(Y.encodeStateAsUpdate(server, next.clientState)));
        if (fetchPath) {
          expect(resets, context).toHaveLength(1);
          expect(resets[0]?.doc.getMap('board').toJSON(), context).toEqual(
            server.getMap('board').toJSON(),
          );
        } else expect(provider.getStatus(), context).toBe('live');
      }
      provider.destroy();
      awareness.destroy();
      for (const reset of resets) reset.doc.destroy();
    }
  });

  it('refuses every strict prefix of a step 2, on both paths', () => {
    server = generatedBoard(prng.create(7)).server;
    const whole = Y.encodeStateAsUpdate(server);
    for (const fetchPath of [false, true]) {
      for (let length = 0; length < whole.byteLength; length += 1) {
        doc = new Y.Doc();
        awareness = new Awareness(doc);
        sockets = [];
        resets = [];
        start();
        if (fetchPath) {
          const { socket, clientState } = open();
          socket.receive(step2Frame(Y.encodeStateAsUpdate(server, clientState)));
          applySent(socket, server);
          doc.getMap('local').set('refused', length);
          socket.fireClose(SyncCloseCode.tooLarge);
        }
        const { socket } = open();
        socket.receive(step2Frame(whole.slice(0, length)));
        const context = `${length} of ${whole.byteLength} bytes, ${fetchPath ? 'fetch' : 'normal'}`;
        expect(resets, context).toEqual([]);
        if (!fetchPath) expect(provider.getStatus(), context).not.toBe('live');
        expect(socket.closedWith, context).toBe(SyncCloseCode.invalidMessage);
        provider.destroy();
        awareness.destroy();
      }
    }
  });
});
