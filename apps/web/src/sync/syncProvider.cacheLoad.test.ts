import {
  LOCAL_ORIGIN,
  MAX_MESSAGE_BYTES,
  MAX_TEXT_LENGTH,
  SyncCloseCode,
  SyncMessage,
} from '@nook/shared';
import { addNotes, docOfClient } from '@nook/shared/test-fixtures';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Awareness } from 'y-protocols/awareness';
import * as syncProtocol from 'y-protocols/sync';
import * as Y from 'yjs';
import { applySent, FakeEnvironment, FakeSocket, syncFrame } from './fakeSync';
import { SyncProvider, type SyncResume } from './syncProvider';

/**
 * A cache load landing after the handshake sends the gateway only what it lacks (issue
 * 176). QA on issue 147 saw a reopened Chromium tab send its whole 14.8 MB cached backlog
 * though the server had about 60% of it.
 */

const CACHE = Symbol('cache');

/** The doc updates a socket sent (sync step 2s and updates), in order. */
function docUpdates(socket: FakeSocket): Uint8Array[] {
  return socket.sent.flatMap((frame) => {
    const decoder = decoding.createDecoder(frame);
    if (decoding.readVarUint(decoder) !== SyncMessage.sync) return [];
    const step = decoding.readVarUint(decoder);
    return step === syncProtocol.messageYjsSyncStep1 ? [] : [decoding.readVarUint8Array(decoder)];
  });
}

const totalBytes = (updates: Uint8Array[]) => updates.reduce((n, u) => n + u.byteLength, 0);

/** Whether `update` holds a struct `stateVector` already covers. */
function resends(update: Uint8Array, stateVector: Uint8Array): boolean {
  const held = Y.decodeStateVector(stateVector);
  const { from } = Y.parseUpdateMeta(update);
  return [...from].some(([client, clock]) => clock < (held.get(client) ?? 0));
}

/** A board of `batches` transactions of notes by client 1; `server` holds the first `held`. */
function board(batches: number[][], held: number) {
  const full = docOfClient(1);
  const server = docOfClient(9);
  batches.forEach((lengths, i) => {
    const before = Y.encodeStateVector(full);
    addNotes(full, lengths);
    if (i < held) Y.applyUpdate(server, Y.encodeStateAsUpdate(full, before));
  });
  return { full, server, cached: Y.encodeStateAsUpdate(full) };
}

describe('SyncProvider: a cache load after the handshake', () => {
  let doc: Y.Doc;
  let awareness: Awareness;
  let environment: FakeEnvironment;
  let sockets: FakeSocket[];
  let provider: SyncProvider | null;

  function start(resumed?: SyncResume) {
    doc = docOfClient(5);
    awareness = new Awareness(doc);
    provider = new SyncProvider({
      url: 'ws://nook.test/api/sync/retro',
      doc,
      awareness,
      environment,
      onReset: () => undefined,
      createSocket: (url) => {
        const socket = new FakeSocket(url);
        sockets.push(socket);
        return socket;
      },
      random: () => 1,
      ...(resumed && { resumed }),
    });
  }

  const latest = () => {
    const socket = sockets.at(-1);
    if (!socket) throw new Error('no socket');
    return socket;
  };

  const stepOne = (socket: FakeSocket, server: Y.Doc) =>
    socket.receive(syncFrame((e) => syncProtocol.writeSyncStep1(e, server)));
  const stepTwo = (socket: FakeSocket, server: Y.Doc) =>
    socket.receive(syncFrame((e) => syncProtocol.writeSyncStep2(e, server)));
  const loadCache = (update: Uint8Array) => Y.applyUpdate(doc, update, CACHE);

  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'],
    });
    environment = new FakeEnvironment();
    sockets = [];
    provider = null;
  });

  afterEach(() => {
    provider?.destroy();
    awareness.destroy();
    vi.useRealTimers();
  });

  it('sends only what the gateway lacks when the cache lands between its step 1 and step 2', () => {
    const { full, server, cached } = board([[300, 300], [300, 300], [300]], 2);
    const serverState = Y.encodeStateVector(server);
    const lacked = Y.encodeStateAsUpdate(full, serverState).byteLength;
    start();
    const socket = latest();
    socket.open();
    stepOne(socket, server);
    loadCache(cached);
    stepTwo(socket, server);
    vi.advanceTimersByTime(1_000);

    const sent = docUpdates(socket);
    expect(sent.some((update) => resends(update, serverState))).toBe(false);
    // The missing notes and the empty reply to step 1: not the whole cached backlog.
    expect(totalBytes(sent)).toBeLessThan(lacked + 16);
    expect(totalBytes(sent)).toBeLessThan(cached.byteLength / 2);
    applySent(socket, server);
    expect(server.getMap('objects').toJSON()).toEqual(full.getMap('objects').toJSON());
  });

  it('sends no doc frame for a cache load the gateway already holds all of', () => {
    const { server, cached } = board([[300], [300]], 2);
    start();
    const socket = latest();
    socket.open();
    stepOne(socket, server);
    vi.advanceTimersByTime(1_000);
    const replied = docUpdates(socket).length;
    loadCache(cached);
    vi.advanceTimersByTime(1_000);
    expect(docUpdates(socket)).toHaveLength(replied);
  });

  it('sends a cache load landing before the gateway step 1 once, in the reply to it', () => {
    const { full, server, cached } = board([[300], [300], [300]], 1);
    const serverState = Y.encodeStateVector(server);
    start();
    const socket = latest();
    socket.open();
    loadCache(cached);
    vi.advanceTimersByTime(1_000);
    expect(docUpdates(socket)).toEqual([]);

    stepOne(socket, server);
    vi.advanceTimersByTime(1_000);
    const sent = docUpdates(socket);
    expect(sent).toHaveLength(1);
    expect(resends(sent[0] ?? new Uint8Array(), serverState)).toBe(false);
    applySent(socket, server);
    expect(server.getMap('objects').toJSON()).toEqual(full.getMap('objects').toJSON());
  });

  it('sends a lacking part too large for one frame in pieces, each within the limit', () => {
    const big = Array.from({ length: 160 }, () => MAX_TEXT_LENGTH);
    const { full, server, cached } = board([[300], big, [300]], 1);
    const serverState = Y.encodeStateVector(server);
    expect(Y.encodeStateAsUpdate(full, serverState).byteLength).toBeGreaterThan(MAX_MESSAGE_BYTES);
    start();
    const socket = latest();
    socket.open();
    stepOne(socket, server);
    loadCache(cached);
    vi.advanceTimersByTime(1_000);

    const frames = socket.sent.filter((frame) => frame[0] === SyncMessage.sync);
    expect(frames.length).toBeGreaterThan(2);
    for (const frame of frames) expect(frame.byteLength).toBeLessThanOrEqual(MAX_MESSAGE_BYTES);
    expect(docUpdates(socket).some((update) => resends(update, serverState))).toBe(false);
    // Applied one by one, in order, as the gateway does.
    for (const update of docUpdates(socket)) Y.applyUpdate(server, update);
    expect(server.getMap('objects').toJSON()).toEqual(full.getMap('objects').toJSON());
  });

  it('never diffs against an earlier socket state vector after a rotation', () => {
    const { full, server, cached } = board([[300], [300]], 1);
    const serverState = Y.encodeStateVector(server);
    start();
    const first = latest();
    first.open();
    // The first socket's gateway holds the first notes, then rotates the socket.
    stepOne(first, server);
    stepTwo(first, new Y.Doc());
    first.fireClose(SyncCloseCode.rotate);

    const second = latest();
    expect(second).not.toBe(first);
    second.open();
    loadCache(cached);
    vi.advanceTimersByTime(1_000);
    // The new socket's gateway hasn't said what it holds yet: nothing is diffed or sent.
    expect(docUpdates(second)).toEqual([]);
    stepOne(second, server);
    vi.advanceTimersByTime(1_000);
    const sent = docUpdates(second);
    expect(sent).toHaveLength(1);
    expect(resends(sent[0] ?? new Uint8Array(), serverState)).toBe(false);
    applySent(second, server);
    expect(server.getMap('objects').toJSON()).toEqual(full.getMap('objects').toJSON());
  });

  it('sends an edit made before a dropped socket got step 1 once, in the next socket reply', () => {
    const { server } = board([[300]], 1);
    const serverState = Y.encodeStateVector(server);
    start();
    const first = latest();
    first.open();
    doc.transact(() => doc.getMap('board').set('edit', 'before step 1'), LOCAL_ORIGIN);
    first.fireClose(1006);
    expect(docUpdates(first)).toEqual([]);

    vi.advanceTimersByTime(10_000);
    const second = latest();
    expect(second).not.toBe(first);
    second.open();
    stepOne(second, server);
    vi.advanceTimersByTime(1_000);
    const sent = docUpdates(second);
    expect(sent).toHaveLength(1);
    expect(resends(sent[0] ?? new Uint8Array(), serverState)).toBe(false);
    applySent(second, server);
    expect(server.getMap('board').toJSON()).toEqual({ edit: 'before step 1' });
    expect(docUpdates(first)).toEqual([]);
  });

  it('diffs a later cache load the same way in a doc fetched after a refusal', () => {
    const { full, server, cached } = board([[300], [300], [300]], 2);
    const serverState = Y.encodeStateVector(server);
    start({ receiveOnly: false, status: 'live' });
    const socket = latest();
    socket.open();
    stepOne(socket, server);
    loadCache(cached);
    vi.advanceTimersByTime(1_000);
    expect(docUpdates(socket).some((update) => resends(update, serverState))).toBe(false);
    applySent(socket, server);
    expect(server.getMap('objects').toJSON()).toEqual(full.getMap('objects').toJSON());
  });

  it('sends nothing of a cache load while receive-only', () => {
    const { server, cached } = board([[300], [300]], 1);
    start({ receiveOnly: true, status: 'live' });
    const socket = latest();
    socket.open();
    stepOne(socket, server);
    loadCache(cached);
    vi.advanceTimersByTime(1_000);
    expect(docUpdates(socket)).toEqual([]);
  });

  describe('drops the socket for an unreadable gateway state vector', () => {
    const cases: [string, number[]][] = [
      ['empty', []],
      ['a truncated count', [0x80]],
      ['more clients than entries', [2, 1, 3]],
      ['a truncated clock', [1, 1, 0x80]],
    ];
    for (const [name, bytes] of cases) {
      it(name, () => {
        const { cached } = board([[300]], 0);
        start();
        const socket = latest();
        socket.open();
        socket.receive(
          syncFrame((e) => {
            encoding.writeVarUint(e, syncProtocol.messageYjsSyncStep1);
            encoding.writeVarUint8Array(e, new Uint8Array(bytes));
          }),
        );
        expect(socket.closedWith).toBe(SyncCloseCode.invalidMessage);
        loadCache(cached);
        vi.advanceTimersByTime(1_000);
        expect(docUpdates(socket)).toEqual([]);
      });
    }
  });
});
