import { SyncCloseCode, type ConnectionStatus } from '@nook/shared';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Awareness } from 'y-protocols/awareness';
import * as syncProtocol from 'y-protocols/sync';
import * as Y from 'yjs';
import { RECONNECT_MAX_MS } from './backoff';
import { applySent, FakeEnvironment, FakeSocket, syncFrame } from './fakeSync';
import { MAX_QUIET_FAILURES, SyncProvider, type SyncReset } from './syncProvider';

vi.mock('yjs', async (importOriginal) => {
  const yjs = await importOriginal<typeof import('yjs')>();
  return { ...yjs, applyUpdate: vi.fn(yjs.applyUpdate) };
});

/**
 * A sync step 2 that doesn't bring the gateway's state never counts as synced (issue
 * 224): y-protocols logs and swallows a step 2 Yjs can't apply, so before this the board
 * said Live (or, after a refusal, handed over a doc) without the gateway's state.
 */

/** A step 2 frame whose bytes are `update`. */
const step2Frame = (update: Uint8Array) =>
  syncFrame((e) => {
    encoding.writeVarUint(e, syncProtocol.messageYjsSyncStep2);
    encoding.writeVarUint8Array(e, update);
  });

/** A sync update frame (a step 2 piece before the last, issue 152) whose bytes are `update`. */
const updateFrame = (update: Uint8Array) => syncFrame((e) => syncProtocol.writeUpdate(e, update));

/** The gateway's copy of the board: a set, a long value and a deletion. */
function serverDoc(): Y.Doc {
  const server = new Y.Doc();
  const board = server.getMap('board');
  board.set('gone', 1);
  board.set('theirs', 'x'.repeat(30));
  board.delete('gone');
  return server;
}

/** A doc unrelated to the gateway's: its whole state, and a diff from its first edit. */
function otherDoc() {
  const other = new Y.Doc();
  other.getMap('board').set('o', 1);
  const before = Y.encodeStateVector(other);
  other.getMap('board').set('p', 2);
  return { whole: Y.encodeStateAsUpdate(other), diff: Y.encodeStateAsUpdate(other, before) };
}

/**
 * Each failure shape that reaches the step 2 path, as the frame the gateway would send
 * a client at state `clientState`. `decodes` says whether Yjs can read its update.
 */
const SHAPES: {
  name: string;
  decodes: boolean;
  frame: (server: Y.Doc, clientState: Uint8Array) => Uint8Array;
}[] = [
  {
    // The frame says the update is longer than what came: lib0 reads what there is.
    name: 'a truncated frame',
    decodes: false,
    frame: (server, clientState) => {
      const update = Y.encodeStateAsUpdate(server, clientState);
      const whole = step2Frame(update);
      return whole.slice(0, whole.byteLength - (update.byteLength >> 1));
    },
  },
  {
    // Yjs integrates the structs before it reads the delete set, so this one would
    // apply in part: `theirs` without the deletion.
    name: 'an update missing its last byte',
    decodes: false,
    frame: (server, clientState) => {
      const update = Y.encodeStateAsUpdate(server, clientState);
      return step2Frame(update.slice(0, -1));
    },
  },
  {
    name: 'garbage bytes',
    decodes: false,
    frame: () => step2Frame(Uint8Array.of(0xff, 0xff, 0xff, 0xff, 0x0f, 1, 2, 3)),
  },
  { name: 'an empty update', decodes: false, frame: () => step2Frame(new Uint8Array()) },
  {
    // Cut for another doc's state: Yjs parks it as pending and applies nothing.
    name: 'a diff for a different doc',
    decodes: true,
    frame: () => step2Frame(otherDoc().diff),
  },
  {
    // Applies, but lacks what the gateway's step 1 said it holds.
    name: 'the whole state of a different doc',
    decodes: true,
    frame: () => step2Frame(otherDoc().whole),
  },
];

describe('SyncProvider: a sync step 2 that doesn’t bring the gateway’s state (issue 224)', () => {
  let doc: Y.Doc;
  let awareness: Awareness;
  let environment: FakeEnvironment;
  let sockets: FakeSocket[];
  let provider: SyncProvider;
  let resets: SyncReset[];
  let synced: number;
  let statuses: (ConnectionStatus | null)[];
  let server: Y.Doc;
  let warn: ReturnType<typeof vi.spyOn>;
  let error: ReturnType<typeof vi.spyOn>;
  const latest = () => {
    const socket = sockets.at(-1);
    if (!socket) throw new Error('no socket');
    return socket;
  };
  const board = (target: Y.Doc) => target.getMap('board').toJSON();

  function start() {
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
      onReset: (reset) => resets.push(reset),
      onSynced: () => (synced += 1),
      random: () => 1,
    });
    provider.subscribe(() => statuses.push(provider.getStatus()));
  }

  /** Opens the latest socket, sends the gateway's step 1, and returns the client's state. */
  function open(): { socket: FakeSocket; clientState: Uint8Array } {
    const socket = latest();
    socket.open();
    const decoder = decoding.createDecoder(socket.sent[0] ?? new Uint8Array());
    decoding.readVarUint(decoder);
    decoding.readVarUint(decoder);
    const clientState = decoding.readVarUint8Array(decoder);
    socket.receive(syncFrame((e) => syncProtocol.writeSyncStep1(e, server)));
    return { socket, clientState };
  }

  /** A whole handshake with the gateway. */
  function connect(): FakeSocket {
    const { socket, clientState } = open();
    socket.receive(step2Frame(Y.encodeStateAsUpdate(server, clientState)));
    return socket;
  }

  /** Waits out the longest backoff: the next socket is created. */
  function waitForSocket(count: number) {
    vi.advanceTimersByTime(RECONNECT_MAX_MS);
    expect(sockets).toHaveLength(count);
  }

  /** A synced socket, then a change the gateway refuses (4422): the fetch socket. */
  function refuse(): FakeSocket {
    const socket = connect();
    applySent(socket, server);
    doc.getMap('board').set('refused', 3);
    socket.fireClose(SyncCloseCode.updateRejected, 'invalid-object');
    expect(sockets).toHaveLength(2);
    return latest();
  }

  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'],
    });
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    doc = new Y.Doc();
    awareness = new Awareness(doc);
    environment = new FakeEnvironment();
    sockets = [];
    resets = [];
    synced = 0;
    statuses = [];
    server = serverDoc();
  });

  afterEach(() => {
    provider.destroy();
    awareness.destroy();
    for (const reset of resets) reset.doc.destroy();
    warn.mockRestore();
    error.mockRestore();
    vi.useRealTimers();
  });

  describe.each(SHAPES)('$name', ({ frame, decodes }) => {
    it('is not Live: drops the socket, and the next handshake syncs', () => {
      start();
      const { socket, clientState } = open();
      socket.receive(frame(server, clientState));
      expect(statuses).not.toContain('live');
      expect(synced).toBe(0);
      expect(socket.closedWith).toBe(SyncCloseCode.invalidMessage);
      // An update Yjs can't read never reaches the doc, not even in part.
      if (!decodes) expect(board(doc)).toEqual({});

      waitForSocket(2);
      connect();
      expect(provider.getStatus()).toBe('live');
      expect(synced).toBe(1);
      expect(board(doc)).toMatchObject({ theirs: 'x'.repeat(30) });
      expect(board(doc)).not.toHaveProperty('gone');
    });

    it('turns Offline, never Live, while every step 2 is like it', () => {
      start();
      for (let attempt = 1; attempt <= MAX_QUIET_FAILURES + 1; attempt += 1) {
        const { socket, clientState } = open();
        socket.receive(frame(server, clientState));
        expect(socket.closedWith).toBe(SyncCloseCode.invalidMessage);
        if (attempt <= MAX_QUIET_FAILURES) waitForSocket(attempt + 1);
      }
      expect(provider.getStatus()).toBe('offline');
      expect(statuses).not.toContain('live');
      expect(synced).toBe(0);
    });

    it('after a refusal: hands over nothing, fetches again, then only the gateway’s state', () => {
      start();
      refuse();
      const { socket, clientState } = open();
      socket.receive(frame(server, clientState));
      expect(resets).toEqual([]);
      expect(socket.closedWith).toBe(SyncCloseCode.invalidMessage);

      waitForSocket(3);
      connect();
      expect(resets).toHaveLength(1);
      // Exactly the gateway's board: nothing of the failed step 2 came along.
      expect(board(resets[0]?.doc ?? new Y.Doc())).toEqual(board(server));
    });
  });

  it('is Live after an empty-but-valid step 2 from an empty board', () => {
    server = new Y.Doc();
    start();
    connect();
    expect(provider.getStatus()).toBe('live');
  });

  it('is Live when the step 2 carries content the gateway itself holds as pending (issue 215)', () => {
    // The gateway can't integrate it either, so its step 1 doesn't count it.
    Y.applyUpdate(server, otherDoc().diff);
    expect(server.store.pendingStructs).not.toBeNull();
    start();
    connect();
    expect(doc.store.pendingStructs).not.toBeNull();
    expect(provider.getStatus()).toBe('live');
  });

  it('is Live when a step 2 comes before any step 1, if it decodes', () => {
    start();
    const socket = latest();
    socket.open();
    socket.receive(step2Frame(Y.encodeStateAsUpdate(server)));
    expect(provider.getStatus()).toBe('live');
  });

  it('is Live when an observer throws after the step 2 is in, and logs it', () => {
    doc.getMap('board').observe(() => {
      throw new Error('observer bug');
    });
    start();
    const socket = connect();
    expect(socket.closedWith).toBeNull();
    expect(provider.getStatus()).toBe('live');
    expect(board(doc)).toMatchObject({ theirs: 'x'.repeat(30) });
    expect(error).toHaveBeenCalled();
  });

  it('is not Live when applying a step 2 that decodes throws before it is in', () => {
    start();
    // No step 1 first, so only the throw can tell.
    const socket = latest();
    socket.open();
    vi.mocked(Y.applyUpdate).mockImplementationOnce(() => {
      throw new Error('integration failed');
    });
    socket.receive(step2Frame(Y.encodeStateAsUpdate(server)));
    expect(statuses).not.toContain('live');
    expect(socket.closedWith).toBe(SyncCloseCode.invalidMessage);
  });

  it('is not Live when a step 2 in pieces lost an earlier piece (issue 152)', () => {
    server = new Y.Doc();
    server.getMap('board').set('first', 1);
    const half = Y.encodeStateVector(server);
    server.getMap('board').set('second', 2);
    start();
    const { socket } = open();
    socket.receive(updateFrame(Uint8Array.of(0xff, 0xff, 0xff)));
    socket.receive(step2Frame(Y.encodeStateAsUpdate(server, half)));
    expect(statuses).not.toContain('live');
    expect(socket.closedWith).toBe(SyncCloseCode.invalidMessage);
  });
});
