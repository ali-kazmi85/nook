import {
  getObjectsMap,
  MAX_MESSAGE_BYTES,
  MAX_TEXT_LENGTH,
  SyncMessage,
  UPLOAD_BURST_BYTES,
  UPLOAD_BYTES_PER_SECOND,
} from '@nook/shared';
import { addNotes, docOfClient, lengthsForSize } from '@nook/shared/test-fixtures';
import * as decoding from 'lib0/decoding';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Awareness } from 'y-protocols/awareness';
import * as syncProtocol from 'y-protocols/sync';
import * as Y from 'yjs';
import { applySent, FakeEnvironment, FakeSocket, syncFrame } from './fakeSync';
import { SyncProvider } from './syncProvider';

/**
 * Changes too large for one frame go out in pieces, in order and paced (ADR-011,
 * issue 147): an offline backlog of any size reaches the gateway.
 */

/** The doc frames a socket sent (sync step 2s and updates): their kind and size. */
function docFrames(socket: FakeSocket): { step: number; bytes: number }[] {
  return socket.sent.flatMap((frame) => {
    const decoder = decoding.createDecoder(frame);
    if (decoding.readVarUint(decoder) !== SyncMessage.sync) return [];
    const step = decoding.readVarUint(decoder);
    return step === syncProtocol.messageYjsSyncStep1 ? [] : [{ step, bytes: frame.byteLength }];
  });
}

/** The size of the step 2 frame a doc would send to an empty gateway. */
function stepTwoBytes(doc: Y.Doc): number {
  return syncFrame((e) => syncProtocol.writeSyncStep2(e, doc, Y.encodeStateVector(new Y.Doc())))
    .byteLength;
}

/** A doc of notes whose step 2 frame to an empty gateway is exactly `bytes`. */
function docOfStepTwo(bytes: number): Y.Doc {
  const build = (lengths: number[]) => {
    const doc = docOfClient(1);
    addNotes(doc, lengths);
    return doc;
  };
  return build(lengthsForSize(bytes, (lengths) => stepTwoBytes(build(lengths))));
}

const noteCount = (doc: Y.Doc) => getObjectsMap(doc).size;

describe('SyncProvider: large changes', () => {
  let doc: Y.Doc;
  let awareness: Awareness;
  let environment: FakeEnvironment;
  let sockets: FakeSocket[];
  let provider: SyncProvider | null;

  function start(withDoc: Y.Doc) {
    doc = withDoc;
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
    });
  }

  const latest = () => {
    const socket = sockets.at(-1);
    if (!socket) throw new Error('no socket');
    return socket;
  };

  /** Opens the latest socket and runs the handshake with a gateway holding `server`. */
  function handshake(server: Y.Doc) {
    const socket = latest();
    socket.open();
    socket.receive(syncFrame((e) => syncProtocol.writeSyncStep2(e, server)));
    socket.receive(syncFrame((e) => syncProtocol.writeSyncStep1(e, server)));
    return socket;
  }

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

  it('sends a step 2 just under or exactly at 1 MB as one frame, as y-protocols writes it', () => {
    for (const bytes of [MAX_MESSAGE_BYTES - 1, MAX_MESSAGE_BYTES]) {
      sockets = [];
      start(docOfStepTwo(bytes));
      const server = new Y.Doc();
      const socket = handshake(server);

      expect(docFrames(socket)).toEqual([{ step: syncProtocol.messageYjsSyncStep2, bytes }]);
      expect(socket.sent.at(-1)).toEqual(
        syncFrame((e) => syncProtocol.writeSyncStep2(e, doc, Y.encodeStateVector(server))),
      );
      provider?.destroy();
      awareness.destroy();
    }
  });

  it('sends a step 2 one byte over 1 MB in pieces within the limit, and all of it arrives', () => {
    start(docOfStepTwo(MAX_MESSAGE_BYTES + 1));
    const server = new Y.Doc();
    const socket = handshake(server);

    const frames = docFrames(socket);
    expect(frames.length).toBeGreaterThanOrEqual(2);
    for (const { bytes } of frames) expect(bytes).toBeLessThanOrEqual(MAX_MESSAGE_BYTES);
    applySent(socket, server);
    expect(noteCount(server)).toBe(noteCount(doc));
    expect(Y.encodeStateVector(server)).toEqual(Y.encodeStateVector(doc));
  });

  it('sends one live change over 1 MB in pieces, and many small ones as they come', () => {
    start(new Y.Doc());
    const server = new Y.Doc();
    const socket = handshake(server);
    const before = docFrames(socket).length;

    addNotes(doc, new Array<number>(110).fill(MAX_TEXT_LENGTH));
    const large = docFrames(socket).slice(before);
    for (let i = 0; i < 20; i++) addNotes(doc, [10]);

    expect(large.length).toBeGreaterThanOrEqual(3);
    for (const { bytes } of large) expect(bytes).toBeLessThanOrEqual(MAX_MESSAGE_BYTES);
    expect(docFrames(socket).length - before - large.length).toBe(20);
    applySent(socket, server);
    expect(noteCount(server)).toBe(130);
  });

  it('paces a backlog past the burst, keeps later changes behind it, and delivers all', () => {
    const offline = new Y.Doc();
    addNotes(offline, new Array<number>(600).fill(MAX_TEXT_LENGTH));
    start(offline);
    const server = new Y.Doc();
    const socket = handshake(server);
    const sentBytes = () => docFrames(socket).reduce((sum, f) => sum + f.bytes, 0);
    expect(sentBytes()).toBeLessThan(UPLOAD_BURST_BYTES + MAX_MESSAGE_BYTES);

    const [later] = addNotes(doc, [5]);
    for (let second = 1; second <= 3; second++) {
      vi.advanceTimersByTime(1_000);
      expect(sentBytes()).toBeLessThan(
        UPLOAD_BURST_BYTES + second * UPLOAD_BYTES_PER_SECOND + MAX_MESSAGE_BYTES,
      );
    }
    vi.advanceTimersByTime(10_000);

    // Applied in the order sent, nothing waits for a missing dependency.
    for (const frame of socket.sent) {
      applySent({ sent: [frame] } as FakeSocket, server);
      expect(server.store.pendingStructs).toBeNull();
    }
    expect(noteCount(server)).toBe(601);
    expect(getObjectsMap(server).has(later ?? '')).toBe(true);
  });

  it('drops waiting pieces when the socket closes; the next handshake sends only the rest', () => {
    const offline = new Y.Doc();
    addNotes(offline, new Array<number>(600).fill(MAX_TEXT_LENGTH));
    start(offline);
    const server = new Y.Doc();
    const first = handshake(server);
    applySent(first, server);
    const delivered = noteCount(server);
    expect(delivered).toBeGreaterThan(0);
    expect(delivered).toBeLessThan(600);
    const sentBefore = first.sent.length;

    first.fireClose(1006);
    vi.advanceTimersByTime(60_000);
    expect(first.sent).toHaveLength(sentBefore);

    const second = handshake(server);
    vi.advanceTimersByTime(60_000);
    applySent(second, server);
    expect(noteCount(server)).toBe(600);
    // Only the notes still missing: each holds 10,000 characters.
    const resent = docFrames(second).reduce((sum, f) => sum + f.bytes, 0);
    expect(resent).toBeLessThan(stepTwoBytes(doc) - delivered * MAX_TEXT_LENGTH);
  });

  it('sends nothing of its own while receive-only, however large', () => {
    start(new Y.Doc());
    handshake(new Y.Doc());
    latest().fireClose(4422, 'board-too-large');
    vi.advanceTimersByTime(20_000);
    const socket = handshake(new Y.Doc());
    addNotes(doc, new Array<number>(110).fill(MAX_TEXT_LENGTH));
    vi.advanceTimersByTime(20_000);
    expect(docFrames(socket)).toEqual([]);
  });
});
