import { SyncCloseCode, SyncMessage } from '@nook/shared';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Awareness, encodeAwarenessUpdate } from 'y-protocols/awareness';
import * as syncProtocol from 'y-protocols/sync';
import * as Y from 'yjs';
import { applySent, FakeEnvironment, FakeSocket, syncFrame } from './fakeSync';
import { SyncProvider, type SyncRejection, type SyncReset, type SyncResume } from './syncProvider';

/** A refused change is rolled back to the gateway's state, not resent (issue 148). */
describe('SyncProvider after a refused change', () => {
  let doc: Y.Doc;
  let awareness: Awareness;
  let environment: FakeEnvironment;
  let sockets: FakeSocket[];
  let provider: SyncProvider;
  let rejections: SyncRejection[];
  let resets: SyncReset[];
  /** The gateway's copy of the board: what it accepted. */
  let server: Y.Doc;
  const latest = () => {
    const socket = sockets.at(-1);
    if (!socket) throw new Error('no socket');
    return socket;
  };
  const board = (target: Y.Doc) => target.getMap('board').toJSON();

  function start(resumed?: SyncResume) {
    provider = new SyncProvider({
      url: 'ws://nook.test/api/sync/retro',
      doc,
      awareness,
      environment,
      createSocket: (url) => {
        const socket = new FakeSocket(url);
        sockets.push(socket);
        return socket;
      },
      onRejected: (rejection) => rejections.push(rejection),
      onReset: (reset) => resets.push(reset),
      random: () => 1,
      ...(resumed && { resumed }),
    });
  }

  /**
   * Opens the latest socket and runs the gateway's side of the handshake: its step 1,
   * and a step 2 with what `server` holds beyond the client's step 1.
   */
  function connect() {
    const socket = latest();
    socket.open();
    const decoder = decoding.createDecoder(socket.sent[0] ?? new Uint8Array());
    decoding.readVarUint(decoder);
    decoding.readVarUint(decoder);
    const stateVector = decoding.readVarUint8Array(decoder);
    socket.receive(syncFrame((e) => syncProtocol.writeSyncStep1(e, server)));
    socket.receive(syncFrame((e) => syncProtocol.writeSyncStep2(e, server, stateVector)));
    return socket;
  }

  /** A synced socket whose frames so far the gateway accepted, then a refused `change`. */
  function refuse(change: () => void, code: number = SyncCloseCode.updateRejected, reason = '') {
    const socket = connect();
    applySent(socket, server);
    change();
    socket.fireClose(code, reason);
    return socket;
  }

  /** What each frame a socket sent was: `step1`, another sync message, or another type. */
  function sentKinds(socket: FakeSocket): string[] {
    return socket.sent.map((frame) => {
      const decoder = decoding.createDecoder(frame);
      const type = decoding.readVarUint(decoder);
      if (type !== SyncMessage.sync) return `type ${type}`;
      const kind = decoding.readVarUint(decoder);
      return kind === syncProtocol.messageYjsSyncStep1 ? 'step1' : `sync ${kind}`;
    });
  }

  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'],
    });
    doc = new Y.Doc();
    awareness = new Awareness(doc);
    awareness.setLocalState({ name: 'Mallory' });
    environment = new FakeEnvironment();
    sockets = [];
    rejections = [];
    resets = [];
    server = new Y.Doc();
    server.getMap('board').set('theirs', 1);
  });

  afterEach(() => {
    provider.destroy();
    awareness.destroy();
    for (const reset of resets) reset.doc.destroy();
    vi.useRealTimers();
  });

  it.each([
    [SyncCloseCode.updateRejected, 'text-too-long'],
    [SyncCloseCode.updateRejected, 'too-many-objects'],
    [SyncCloseCode.updateRejected, 'invalid-object'],
    [SyncCloseCode.tooLarge, ''],
  ])(
    'refused with %i %s: fetches the gateway’s state at once and hands it over',
    (code, reason) => {
      start();
      doc.getMap('board').set('accepted', 2);
      refuse(() => doc.getMap('board').set('refused', 3), code, reason);
      expect(rejections).toEqual([{ code, reason }]);
      // At once, not after the 1 s backoff.
      expect(sockets).toHaveLength(2);

      const fetch = connect();
      expect(resets).toHaveLength(1);
      const [reset] = resets;
      expect(board(reset?.doc ?? new Y.Doc())).toEqual({ theirs: 1, accepted: 2 });
      expect(reset?.doc.clientID).not.toBe(doc.clientID);
      expect(reset).toMatchObject({ receiveOnly: false, status: 'live' });
      // The provider stops: the fetch socket closes and nothing reconnects.
      expect(fetch.closedWith).toBe(1000);
      vi.advanceTimersByTime(60_000);
      expect(sockets).toHaveLength(2);
      expect(fetch.sent).toHaveLength(1);
    },
  );

  it('fetches receive-only: a step 1, but no state, edits or presence of its own', () => {
    start();
    refuse(() => doc.getMap('board').set('refused', 3));
    const fetch = latest();
    fetch.open();
    doc.getMap('board').set('during', 4);
    awareness.setLocalState({ name: 'Mallory', cursor: 1 });
    fetch.receive(syncFrame((e) => syncProtocol.writeSyncStep1(e, server)));
    fetch.receive(Uint8Array.of(SyncMessage.queryAwareness));
    const other = new Awareness(new Y.Doc());
    other.setLocalState({ name: 'Omar' });
    const presence = encoding.createEncoder();
    encoding.writeVarUint(presence, SyncMessage.awareness);
    encoding.writeVarUint8Array(presence, encodeAwarenessUpdate(other, [other.clientID]));
    fetch.receive(encoding.toUint8Array(presence));

    expect(sentKinds(fetch)).toEqual(['step1']);
    // Its step 1 is the empty doc's: the whole board comes back.
    const decoder = decoding.createDecoder(fetch.sent[0] ?? new Uint8Array());
    decoding.readVarUint(decoder);
    decoding.readVarUint(decoder);
    expect(Y.decodeStateVector(decoding.readVarUint8Array(decoder)).size).toBe(0);
    // Others' presence is left for the doc handed over.
    expect(awareness.getStates().has(other.clientID)).toBe(false);
    other.destroy();
  });

  it('puts others’ changes that arrive during the fetch into the fetched doc', () => {
    start();
    refuse(() => doc.getMap('board').set('refused', 3));
    const fetch = latest();
    fetch.open();
    const before = Y.encodeStateVector(server);
    server.getMap('board').set('peer', 5);
    fetch.receive(
      syncFrame((e) => syncProtocol.writeUpdate(e, Y.encodeStateAsUpdate(server, before))),
    );
    fetch.receive(syncFrame((e) => syncProtocol.writeSyncStep2(e, server)));
    expect(board(resets[0]?.doc ?? new Y.Doc())).toEqual({ theirs: 1, peer: 5 });
    // The doc being left behind gets nothing more.
    expect(board(doc)).toEqual({ theirs: 1, refused: 3 });
  });

  it('keeps fetching through drops, with backoff, and pauses while offline', () => {
    start();
    refuse(() => doc.getMap('board').set('refused', 3));
    latest().open();
    latest().fireClose(1006);
    expect(sockets).toHaveLength(2);
    vi.advanceTimersByTime(4_000);
    expect(sockets).toHaveLength(3);
    environment.goOffline();
    expect(latest().closedWith).toBe(1000);
    vi.advanceTimersByTime(60_000);
    expect(sockets).toHaveLength(3);
    environment.goOnline();
    expect(sentKinds(connect())).toEqual(['step1']);
    expect(board(resets[0]?.doc ?? new Y.Doc())).toEqual({ theirs: 1 });
  });

  it('starts no second fetch when the fetch itself is refused', () => {
    start();
    refuse(() => doc.getMap('board').set('refused', 3));
    latest().open();
    latest().fireClose(SyncCloseCode.updateRejected, 'board-too-large');
    // The usual backoff, not another fetch at once.
    expect(sockets).toHaveLength(2);
    vi.advanceTimersByTime(4_000);
    expect(sockets).toHaveLength(3);
    connect();
    expect(resets).toHaveLength(1);
    expect(resets[0]?.receiveOnly).toBe(true);
  });

  it('destroys the doc being fetched and closes its socket when the board closes', () => {
    start();
    refuse(() => doc.getMap('board').set('refused', 3));
    const fetch = latest();
    fetch.open();
    const destroyed = vi.spyOn(Y.Doc.prototype, 'destroy');
    provider.destroy();
    expect(fetch.closedWith).toBe(1000);
    expect(destroyed).toHaveBeenCalledOnce();
    expect(destroyed.mock.contexts[0]).not.toBe(doc);
    destroyed.mockRestore();
    fetch.receive(syncFrame((e) => syncProtocol.writeSyncStep2(e, server)));
    expect(resets).toEqual([]);
  });

  it('does not reset for the message budget (4429): it sends the change again', () => {
    start();
    refuse(() => doc.getMap('board').set('paced', 3), SyncCloseCode.rateLimited, 'rate limited');
    expect(sockets).toHaveLength(1);
    vi.advanceTimersByTime(1_000);
    const socket = connect();
    applySent(socket, server);
    expect(board(server)).toEqual({ theirs: 1, paced: 3 });
    expect(resets).toEqual([]);
  });

  it('never resets a doc holding only the gateway’s state, until it changes locally', () => {
    start({ receiveOnly: false, status: 'live' });
    expect(provider.getStatus()).toBe('live');
    refuse(() => undefined);
    vi.advanceTimersByTime(1_000);
    expect(sockets).toHaveLength(2);
    expect(resets).toEqual([]);

    refuse(() => doc.getMap('board').set('refused', 3));
    expect(sockets).toHaveLength(3);
    connect();
    expect(board(resets[0]?.doc ?? new Y.Doc())).toEqual({ theirs: 1 });
  });

  it('after a size-limit refusal, the next provider only receives (#24)', () => {
    start();
    refuse(
      () => doc.getMap('board').set('refused', 3),
      SyncCloseCode.updateRejected,
      'board-too-large',
    );
    connect();
    const [reset] = resets;
    if (!reset) throw new Error('no reset');
    expect(reset.receiveOnly).toBe(true);
    provider.destroy();

    doc = reset.doc;
    awareness.destroy();
    awareness = new Awareness(doc);
    start({ receiveOnly: reset.receiveOnly, status: reset.status });
    const socket = connect();
    socket.receive(syncFrame((e) => syncProtocol.writeSyncStep1(e, server)));
    doc.getMap('board').set('later', 4);
    server.getMap('board').set('peer', 5);
    socket.receive(
      syncFrame((e) =>
        syncProtocol.writeUpdate(e, Y.encodeStateAsUpdate(server, Y.encodeStateVector(doc))),
      ),
    );
    // Others' changes arrive; nothing of this client's doc goes out, step 2 or update.
    expect(board(doc)).toEqual({ theirs: 1, later: 4, peer: 5 });
    expect(socket.updates()).toBe(0);
    expect(sentKinds(socket).filter((kind) => kind.startsWith('sync'))).toEqual([]);
    expect(provider.getStatus()).toBe('live');
  });

  it('after any other refusal, the next provider sends its new edits', () => {
    start();
    refuse(
      () => doc.getMap('board').set('refused', 3),
      SyncCloseCode.updateRejected,
      'too-many-objects',
    );
    connect();
    const [reset] = resets;
    if (!reset) throw new Error('no reset');
    expect(reset.receiveOnly).toBe(false);
    provider.destroy();

    doc = reset.doc;
    awareness.destroy();
    awareness = new Awareness(doc);
    start({ receiveOnly: reset.receiveOnly, status: reset.status });
    const socket = connect();
    doc.getMap('board').set('mine', 6);
    applySent(socket, server);
    expect(board(server)).toEqual({ theirs: 1, mine: 6 });
  });

  describe('over every close the gateway can send', () => {
    const codes = [
      1000,
      1006,
      SyncCloseCode.tooLarge,
      SyncCloseCode.slowConsumer,
      SyncCloseCode.rotate,
      SyncCloseCode.invalidMessage,
      SyncCloseCode.deadSocket,
      SyncCloseCode.updateRejected,
      SyncCloseCode.rateLimited,
      SyncCloseCode.persistFailed,
      SyncCloseCode.loadFailed,
      4999,
    ];
    const reasons = ['', 'text-too-long', 'board-too-large', 'Board-Too-Large', ' ', 'ünknown ✓'];
    const cases = codes.flatMap((code) =>
      reasons.flatMap((reason) => [true, false].map((dirty) => ({ code, reason, dirty }))),
    );

    it.each(cases)('close $code "$reason", doc dirty: $dirty', ({ code, reason, dirty }) => {
      start(dirty ? undefined : { receiveOnly: false, status: null });
      refuse(() => undefined, code, reason);
      vi.advanceTimersByTime(20_000);
      const rollsBack =
        (code === SyncCloseCode.updateRejected || code === SyncCloseCode.tooLarge) && dirty;
      const fetch = latest();
      const reply = connect();
      expect(reply).toBe(fetch);
      expect(resets).toHaveLength(rollsBack ? 1 : 0);
      // Receive-only only for exactly the size-limit reason of a 4422.
      const receiveOnly = code === SyncCloseCode.updateRejected && reason === 'board-too-large';
      if (rollsBack) expect(resets[0]?.receiveOnly).toBe(receiveOnly);
      else expect(sentKinds(reply).includes('sync 1')).toBe(!receiveOnly);
    });
  });

  it('retries the fetch after an unreadable frame, and still hands over', () => {
    const frame = Uint8Array.of(SyncMessage.sync, 9);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    start();
    refuse(() => doc.getMap('board').set('refused', 3));
    const fetch = latest();
    fetch.open();
    fetch.receive(frame);
    expect(fetch.closedWith).toBe(SyncCloseCode.invalidMessage);
    expect(resets).toEqual([]);
    vi.advanceTimersByTime(4_000);
    expect(sockets).toHaveLength(3);
    connect();
    expect(board(resets[0]?.doc ?? new Y.Doc())).toEqual({ theirs: 1 });
    warn.mockRestore();
  });

  it('hands over a doc whose truncated step 2 Yjs skipped, and the next handshake fills it', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    start();
    refuse(() => doc.getMap('board').set('refused', 3));
    const fetch = latest();
    fetch.open();
    fetch.receive(Uint8Array.of(SyncMessage.sync, syncProtocol.messageYjsSyncStep2, 40, 1));
    const [reset] = resets;
    if (!reset) throw new Error('no reset');
    expect(board(reset.doc)).toEqual({});
    provider.destroy();

    doc = reset.doc;
    awareness.destroy();
    awareness = new Awareness(doc);
    start({ receiveOnly: reset.receiveOnly, status: reset.status });
    connect();
    expect(board(doc)).toEqual({ theirs: 1 });
    error.mockRestore();
  });

  it('ignores heartbeat replies and unknown frame types while fetching', () => {
    start();
    refuse(() => doc.getMap('board').set('refused', 3));
    const fetch = latest();
    fetch.open();
    fetch.receive(Uint8Array.of(SyncMessage.heartbeat));
    fetch.receive(Uint8Array.of(77));
    expect(fetch.closedWith).toBeNull();
    expect(sentKinds(fetch)).toEqual(['step1']);
    connect();
    expect(resets).toHaveLength(1);
  });
});
