import { LOCAL_ORIGIN, SyncCloseCode, SyncMessage } from '@nook/shared';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from 'y-protocols/awareness';
import * as syncProtocol from 'y-protocols/sync';
import * as Y from 'yjs';
import { HEARTBEAT_TIMEOUT_MS } from './heartbeat';
import {
  RECONNECTING_AFTER_MS,
  RECONNECTING_AFTER_ROTATION_MS,
  STABLE_AFTER_MS,
  SyncProvider,
  type SyncEnvironment,
  type SyncRejection,
  type SyncSocket,
} from './syncProvider';

const CONNECTING = 0;
const OPEN = 1;
const CLOSED = 3;

class FakeSocket extends EventTarget implements SyncSocket {
  binaryType: BinaryType = 'blob';
  readyState = CONNECTING;
  sent: Uint8Array[] = [];
  closedWith: number | undefined | null = null;

  constructor(readonly url: string) {
    super();
  }

  send(data: Uint8Array): void {
    this.sent.push(data);
  }

  /** Like a dead connection: no `close` event until `fireClose`. */
  close(code?: number): void {
    this.closedWith = code;
    this.readyState = 2;
  }

  open(): void {
    this.readyState = OPEN;
    this.dispatchEvent(new Event('open'));
  }

  receive(data: Uint8Array): void {
    const buffer = data.slice().buffer;
    this.dispatchEvent(new MessageEvent('message', { data: buffer }));
  }

  fireClose(code = 1006, reason = ''): void {
    this.readyState = CLOSED;
    const event = new Event('close') as Event & { code: number; reason: string };
    event.code = code;
    event.reason = reason;
    this.dispatchEvent(event);
  }

  /** Message types of the frames sent so far. */
  types(): number[] {
    return this.sent.map((frame) => decoding.readVarUint(decoding.createDecoder(frame)));
  }

  /** How many doc updates (sync messages of the update kind) were sent. */
  updates(): number {
    return this.sent.filter((frame) => {
      const decoder = decoding.createDecoder(frame);
      return (
        decoding.readVarUint(decoder) === SyncMessage.sync &&
        decoding.readVarUint(decoder) === syncProtocol.messageYjsUpdate
      );
    }).length;
  }
}

class FakeEnvironment implements SyncEnvironment {
  online = true;
  handlers: Parameters<SyncEnvironment['watch']>[0] | null = null;
  isOnline = () => this.online;
  watch(handlers: Parameters<SyncEnvironment['watch']>[0]) {
    this.handlers = handlers;
    return () => {
      this.handlers = null;
    };
  }
  goOffline() {
    this.online = false;
    this.handlers?.offline();
  }
  goOnline() {
    this.online = true;
    this.handlers?.online();
  }
}

function syncFrame(write: (encoder: encoding.Encoder) => void): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, SyncMessage.sync);
  write(encoder);
  return encoding.toUint8Array(encoder);
}

/** Applies every sync frame the client sent to `doc`, as the gateway would. */
function applySent(socket: FakeSocket, doc: Y.Doc): void {
  for (const frame of socket.sent) {
    const decoder = decoding.createDecoder(frame);
    if (decoding.readVarUint(decoder) !== SyncMessage.sync) continue;
    syncProtocol.readSyncMessage(decoder, encoding.createEncoder(), doc, 'client');
  }
}

describe('SyncProvider', () => {
  let doc: Y.Doc;
  let awareness: Awareness;
  let environment: FakeEnvironment;
  let sockets: FakeSocket[];
  let provider: SyncProvider;
  let rejections: SyncRejection[];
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
      environment,
      createSocket: (url) => {
        const socket = new FakeSocket(url);
        sockets.push(socket);
        return socket;
      },
      onRejected: (rejection) => rejections.push(rejection),
      random: () => 1,
    });
  }

  /** Opens the latest socket and completes the handshake from a server holding `server`. */
  function connect(server = new Y.Doc()) {
    const socket = latest();
    socket.open();
    socket.receive(syncFrame((e) => syncProtocol.writeSyncStep2(e, server)));
    return socket;
  }

  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'],
    });
    doc = new Y.Doc();
    awareness = new Awareness(doc);
    environment = new FakeEnvironment();
    sockets = [];
    rejections = [];
  });

  afterEach(() => {
    provider.destroy();
    awareness.destroy();
    vi.useRealTimers();
  });

  it('opens a binary socket to the gateway and starts the handshake on open', () => {
    start();
    expect(sockets).toHaveLength(1);
    expect(latest().url).toBe('ws://nook.test/api/sync/retro');
    expect(latest().binaryType).toBe('arraybuffer');

    latest().open();
    const decoder = decoding.createDecoder(latest().sent[0] ?? new Uint8Array());
    expect(decoding.readVarUint(decoder)).toBe(SyncMessage.sync);
    expect(decoding.readVarUint(decoder)).toBe(syncProtocol.messageYjsSyncStep1);
  });

  it('exchanges what each side is missing on connect', () => {
    doc.getMap('board').set('mine', 1);
    const server = new Y.Doc();
    server.getMap('board').set('theirs', 2);
    start();
    const socket = connect(server);
    socket.receive(syncFrame((e) => syncProtocol.writeSyncStep1(e, server)));
    applySent(socket, server);

    expect(doc.getMap('board').toJSON()).toEqual({ mine: 1, theirs: 2 });
    expect(server.getMap('board').toJSON()).toEqual({ mine: 1, theirs: 2 });
  });

  it('sends changes of every origin but its own, undo and redo included', () => {
    start();
    const socket = connect();
    const undo = new Y.UndoManager(doc.getMap('board'), {
      trackedOrigins: new Set([LOCAL_ORIGIN]),
    });
    doc.transact(() => doc.getMap('board').set('note', 'a'), LOCAL_ORIGIN);
    doc.transact(() => doc.getMap('board').set('seeded', true), Symbol('cache'));
    undo.undo();

    const server = new Y.Doc();
    applySent(socket, server);
    expect(server.getMap('board').toJSON()).toEqual({ seeded: true });
    expect(socket.updates()).toBe(3);

    const remote = new Y.Doc();
    remote.getMap('board').set('remote', 1);
    socket.receive(syncFrame((e) => syncProtocol.writeUpdate(e, Y.encodeStateAsUpdate(remote))));
    expect(doc.getMap('board').get('remote')).toBe(1);
    expect(socket.updates()).toBe(3);
    undo.destroy();
  });

  it('shows no status for the first second, then Reconnecting', () => {
    start();
    expect(provider.getStatus()).toBeNull();
    vi.advanceTimersByTime(999);
    expect(provider.getStatus()).toBeNull();
    vi.advanceTimersByTime(1);
    expect(provider.getStatus()).toBe('reconnecting');
    connect();
    expect(provider.getStatus()).toBe('live');
  });

  it('notifies subscribers when the status changes', () => {
    start();
    const listener = vi.fn();
    provider.subscribe(listener);
    connect();
    expect(listener).toHaveBeenCalledTimes(1);
    latest().fireClose();
    vi.advanceTimersByTime(1_000);
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('stays Live through a drop that recovers within 1 s, then says Reconnecting', () => {
    start();
    connect();
    vi.advanceTimersByTime(STABLE_AFTER_MS);
    latest().fireClose(SyncCloseCode.persistFailed);
    vi.advanceTimersByTime(500);
    expect(sockets).toHaveLength(2);
    expect(provider.getStatus()).toBe('live');
    latest().fireClose();
    vi.advanceTimersByTime(499);
    expect(provider.getStatus()).toBe('live');
    vi.advanceTimersByTime(1);
    expect(provider.getStatus()).toBe('reconnecting');
  });

  it('reconnects at once after a planned rotation (4000), without a status change', () => {
    start();
    connect();
    latest().fireClose(SyncCloseCode.rotate);
    expect(sockets).toHaveLength(2);
    connect();
    vi.advanceTimersByTime(5_000);
    expect(provider.getStatus()).toBe('live');
  });

  it('stays Live through a planned rotation whose reconnect syncs within the longer grace', () => {
    start();
    connect();
    const seen: (string | null)[] = [];
    provider.subscribe(() => seen.push(provider.getStatus()));
    latest().fireClose(SyncCloseCode.rotate);
    expect(sockets).toHaveLength(2);
    // A slow upgrade from far away (#67): well past the 1 s an unplanned drop gets.
    vi.advanceTimersByTime(RECONNECTING_AFTER_ROTATION_MS - 1);
    expect(provider.getStatus()).toBe('live');
    connect();
    vi.advanceTimersByTime(RECONNECTING_AFTER_ROTATION_MS);
    expect(provider.getStatus()).toBe('live');
    expect(seen).toEqual([]);
  });

  it('says Reconnecting once a rotation’s reconnect has not synced within the longer grace', () => {
    start();
    connect();
    latest().fireClose(SyncCloseCode.rotate);
    vi.advanceTimersByTime(RECONNECTING_AFTER_ROTATION_MS - 1);
    expect(provider.getStatus()).toBe('live');
    vi.advanceTimersByTime(1);
    expect(provider.getStatus()).toBe('reconnecting');
    connect();
    expect(provider.getStatus()).toBe('live');
  });

  it('keeps the longer grace when the reconnect after a rotation fails', () => {
    start();
    connect();
    latest().fireClose(SyncCloseCode.rotate);
    latest().fireClose();
    vi.advanceTimersByTime(RECONNECTING_AFTER_ROTATION_MS - 1);
    expect(provider.getStatus()).toBe('live');
    vi.advanceTimersByTime(1);
    expect(provider.getStatus()).toBe('reconnecting');
  });

  it('gives an unplanned close of a synced socket only the 1 s grace', () => {
    start();
    connect();
    latest().fireClose(SyncCloseCode.persistFailed);
    vi.advanceTimersByTime(RECONNECTING_AFTER_MS - 1);
    expect(provider.getStatus()).toBe('live');
    vi.advanceTimersByTime(1);
    expect(provider.getStatus()).toBe('reconnecting');
  });

  it('backs off exponentially with jitter and turns Offline after more than 3 failures', () => {
    start();
    const waits: number[] = [];
    for (let attempt = 0; attempt < 6; attempt += 1) {
      latest().fireClose();
      const before = sockets.length;
      let waited = 0;
      while (sockets.length === before) {
        vi.advanceTimersByTime(100);
        waited += 100;
      }
      waits.push(waited);
      if (attempt === 2) expect(provider.getStatus()).toBe('reconnecting');
    }
    // random() = 1: the full step, 500 ms doubling per failure, capped at 10 s.
    expect(waits).toEqual([1_000, 2_000, 4_000, 8_000, 10_000, 10_000]);
    expect(provider.getStatus()).toBe('offline');
    connect();
    expect(provider.getStatus()).toBe('live');
  });

  it('keeps backing off when every socket syncs and is then refused (4422)', () => {
    start();
    const waits: number[] = [];
    for (let attempt = 0; attempt < 5; attempt += 1) {
      connect();
      latest().fireClose(SyncCloseCode.updateRejected);
      const before = sockets.length;
      let waited = 0;
      while (sockets.length === before) {
        vi.advanceTimersByTime(100);
        waited += 100;
      }
      waits.push(waited);
    }
    expect(waits).toEqual([1_000, 2_000, 4_000, 8_000, 10_000]);
    expect(provider.getStatus()).toBe('offline');
  });

  it('reports the gateway refusing its frames (4422, 1009, 4429) with code and reason (#24)', () => {
    start();
    const closes: [number, string][] = [
      [SyncCloseCode.updateRejected, 'too-many-objects'],
      [SyncCloseCode.tooLarge, ''],
      [SyncCloseCode.rateLimited, 'rate limited'],
      [SyncCloseCode.rotate, 'rotate'],
      [SyncCloseCode.persistFailed, 'persist failed'],
      [1006, ''],
    ];
    for (const [code, reason] of closes) {
      connect();
      latest().fireClose(code, reason);
      vi.advanceTimersByTime(20_000);
    }
    expect(rejections).toEqual([
      { code: SyncCloseCode.updateRejected, reason: 'too-many-objects' },
      { code: SyncCloseCode.tooLarge, reason: '' },
      { code: SyncCloseCode.rateLimited, reason: 'rate limited' },
    ]);
    // A refusal still reconnects, with the usual backoff.
    expect(sockets).toHaveLength(closes.length + 1);
  });

  it('only receives once the board refused a change for its size limit (#24)', () => {
    start();
    connect();
    doc.getMap('board').set('refused', 1);
    latest().fireClose(SyncCloseCode.updateRejected, 'board-too-large');
    vi.advanceTimersByTime(20_000);

    const server = new Y.Doc();
    server.getMap('board').set('theirs', 2);
    const socket = connect(server);
    socket.receive(syncFrame((e) => syncProtocol.writeSyncStep1(e, server)));
    doc.getMap('board').set('later', 3);
    const peer = new Y.Doc();
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(server));
    peer.getMap('board').set('peer', 4);
    socket.receive(
      syncFrame((e) =>
        syncProtocol.writeUpdate(e, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(server))),
      ),
    );
    applySent(socket, server);

    // Others' changes arrive; nothing of this client's doc goes out, step 2 or update.
    expect(doc.getMap('board').toJSON()).toEqual({ refused: 1, theirs: 2, later: 3, peer: 4 });
    expect(server.getMap('board').toJSON()).toEqual({ theirs: 2 });
    expect(socket.updates()).toBe(0);
    expect(provider.getStatus()).toBe('live');
  });

  it('keeps sending after a refusal for any other reason', () => {
    start();
    connect();
    latest().fireClose(SyncCloseCode.updateRejected, 'too-many-objects');
    vi.advanceTimersByTime(20_000);
    const server = new Y.Doc();
    const socket = connect(server);
    doc.getMap('board').set('mine', 1);
    applySent(socket, server);
    expect(server.getMap('board').toJSON()).toEqual({ mine: 1 });
  });

  it('resets the backoff once a socket has stayed synced for 10 s', () => {
    start();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      connect();
      latest().fireClose(SyncCloseCode.persistFailed);
      vi.advanceTimersByTime(10_000);
    }
    connect();
    vi.advanceTimersByTime(STABLE_AFTER_MS);
    latest().fireClose(SyncCloseCode.persistFailed);
    const before = sockets.length;
    vi.advanceTimersByTime(499);
    expect(sockets).toHaveLength(before);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(before + 1);
  });

  it('does not count a rotation as immediate if the socket never synced', () => {
    start();
    latest().fireClose(SyncCloseCode.rotate);
    expect(sockets).toHaveLength(1);
    vi.advanceTimersByTime(1_000);
    expect(sockets).toHaveLength(2);
  });

  it('pauses while the browser is offline and resumes as soon as it is back', () => {
    start();
    const first = connect();
    environment.goOffline();
    expect(first.closedWith).toBe(1000);
    expect(provider.getStatus()).toBe('offline');
    vi.advanceTimersByTime(60_000);
    expect(sockets).toHaveLength(1);

    environment.goOnline();
    expect(sockets).toHaveLength(2);
    expect(provider.getStatus()).toBe('offline');
    connect();
    expect(provider.getStatus()).toBe('live');
  });

  it('says Reconnecting if the connection is not back 1 s after the network returns', () => {
    start();
    connect();
    environment.goOffline();
    environment.goOnline();
    vi.advanceTimersByTime(1_000);
    expect(provider.getStatus()).toBe('reconnecting');
  });

  it('starts Offline without trying when the browser is offline', () => {
    environment.online = false;
    start();
    expect(provider.getStatus()).toBe('offline');
    expect(sockets).toHaveLength(0);
  });

  it('retries at once when the tab becomes visible during a backoff', () => {
    start();
    latest().fireClose();
    latest();
    environment.handlers?.visible();
    expect(sockets).toHaveLength(2);
  });

  it('treats a silent socket as dead: closes it with 4408 and reconnects once', () => {
    start();
    const dead = connect();
    vi.advanceTimersByTime(HEARTBEAT_TIMEOUT_MS + 5_000);
    expect(dead.closedWith).toBe(SyncCloseCode.deadSocket);
    vi.advanceTimersByTime(500);
    expect(sockets).toHaveLength(2);

    dead.fireClose(SyncCloseCode.deadSocket);
    vi.advanceTimersByTime(20_000);
    expect(sockets).toHaveLength(2);
  });

  it('sends its own presence on open and on change, and never others’', () => {
    awareness.setLocalState({ name: 'Ali' });
    start();
    const socket = latest();
    socket.open();
    expect(socket.types()).toEqual([SyncMessage.sync, SyncMessage.awareness]);

    awareness.setLocalStateField('name', 'Sara');
    expect(socket.types().filter((t) => t === SyncMessage.awareness)).toHaveLength(2);

    const other = new Awareness(new Y.Doc());
    other.setLocalState({ name: 'Omar' });
    const update = encodeAwarenessUpdate(other, [other.clientID]);
    socket.receive(
      (() => {
        const encoder = encoding.createEncoder();
        encoding.writeVarUint(encoder, SyncMessage.awareness);
        encoding.writeVarUint8Array(encoder, update);
        return encoding.toUint8Array(encoder);
      })(),
    );
    expect(awareness.getStates().get(other.clientID)).toEqual({ name: 'Omar' });
    expect(socket.types().filter((t) => t === SyncMessage.awareness)).toHaveLength(2);

    socket.receive(Uint8Array.of(SyncMessage.queryAwareness));
    expect(socket.types().filter((t) => t === SyncMessage.awareness)).toHaveLength(3);

    socket.fireClose();
    expect(awareness.getStates().has(other.clientID)).toBe(false);
    expect(awareness.getLocalState()).toEqual({ name: 'Sara' });
    other.destroy();
  });

  it('does not relay presence changes that are not its own', () => {
    start();
    const socket = connect();
    const sent = socket.sent.length;
    const other = new Awareness(new Y.Doc());
    other.setLocalState({ name: 'Omar' });
    applyAwarenessUpdate(awareness, encodeAwarenessUpdate(other, [other.clientID]), 'timeout');
    expect(awareness.getStates().has(other.clientID)).toBe(true);
    expect(socket.sent.length).toBe(sent);
    other.destroy();
  });

  it('drops the connection on an unreadable frame and reconnects', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    start();
    const socket = connect();
    socket.receive(Uint8Array.of(SyncMessage.sync, 9));
    expect(socket.closedWith).toBe(SyncCloseCode.invalidMessage);
    expect(warn).toHaveBeenCalled();
    vi.advanceTimersByTime(1_000);
    expect(sockets).toHaveLength(2);
    warn.mockRestore();
  });

  it('stops everything when destroyed', () => {
    start();
    const socket = connect();
    const sent = socket.sent.length;
    provider.destroy();
    expect(socket.closedWith).toBe(1000);
    expect(environment.handlers).toBeNull();
    doc.getMap('board').set('after', 1);
    socket.fireClose();
    vi.advanceTimersByTime(60_000);
    expect(socket.sent.length).toBe(sent);
    expect(sockets).toHaveLength(1);
  });
});
