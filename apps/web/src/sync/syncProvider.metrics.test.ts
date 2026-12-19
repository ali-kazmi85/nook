import { SyncCloseCode } from '@nook/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Awareness } from 'y-protocols/awareness';
import * as syncProtocol from 'y-protocols/sync';
import * as Y from 'yjs';
import { FakeEnvironment, FakeSocket, syncFrame } from './fakeSync';
import { SyncProvider, type SyncReset, type SyncResume, type SyncTiming } from './syncProvider';

/** The timings the provider reports for the client metrics beacon (#27). */
describe('SyncProvider onSynced', () => {
  let doc: Y.Doc;
  let awareness: Awareness;
  let sockets: FakeSocket[];
  let providers: SyncProvider[];
  let timings: SyncTiming[];
  let resets: SyncReset[];
  const latest = () => {
    const socket = sockets.at(-1);
    if (!socket) throw new Error('no socket');
    return socket;
  };

  function start(target = doc, resumed?: SyncResume) {
    const provider = new SyncProvider({
      url: 'ws://nook.test/api/sync/retro',
      doc: target,
      awareness,
      environment: new FakeEnvironment(),
      createSocket: (url) => {
        const socket = new FakeSocket(url);
        sockets.push(socket);
        return socket;
      },
      onReset: (reset) => resets.push(reset),
      onSynced: (timing) => timings.push(timing),
      random: () => 1,
      ...(resumed && { resumed }),
    });
    providers.push(provider);
    return provider;
  }

  /** Opens the latest socket, waits `ms`, then completes the handshake. */
  function syncAfter(ms: number, server = new Y.Doc()) {
    const socket = latest();
    socket.open();
    socket.receive(syncFrame((e) => syncProtocol.writeSyncStep1(e, server)));
    vi.advanceTimersByTime(ms);
    socket.receive(syncFrame((e) => syncProtocol.writeSyncStep2(e, server)));
    return socket;
  }

  /** Advances time until the provider's backoff opens its next socket. */
  function waitForSocket() {
    const count = sockets.length;
    for (let waited = 0; sockets.length === count; waited += 10) {
      if (waited > 60_000) throw new Error('no reconnect');
      vi.advanceTimersByTime(10);
    }
  }

  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'],
    });
    doc = new Y.Doc();
    awareness = new Awareness(doc);
    sockets = [];
    providers = [];
    timings = [];
    resets = [];
  });

  afterEach(() => {
    for (const provider of providers) provider.destroy();
    awareness.destroy();
    vi.useRealTimers();
  });

  it('reports the first sync as no reconnect, timed from opening the socket', () => {
    vi.advanceTimersByTime(5_000);
    start();
    vi.advanceTimersByTime(40);

    syncAfter(120);

    expect(timings).toEqual([{ ms: 160, reconnect: false }]);
  });

  it('reports each later socket’s sync as a reconnect, timed from that socket', () => {
    start();
    syncAfter(100);
    latest().fireClose(SyncCloseCode.rotate);
    syncAfter(250);
    latest().fireClose(1006);
    // The backoff before the next attempt is not part of its time to sync.
    waitForSocket();
    syncAfter(30);

    expect(timings).toEqual([
      { ms: 100, reconnect: false },
      { ms: 250, reconnect: true },
      { ms: 30, reconnect: true },
    ]);
  });

  it('reports nothing for a socket that never syncs, or for a repeated step 2', () => {
    start();
    latest().open();
    latest().fireClose(1006);
    waitForSocket();
    const socket = syncAfter(10);
    socket.receive(syncFrame((e) => syncProtocol.writeSyncStep2(e, new Y.Doc())));

    expect(timings).toEqual([{ ms: 10, reconnect: false }]);
  });

  it('reports no fetch after a refusal, and the handed-over doc’s first sync as a reconnect', () => {
    start();
    syncAfter(50);
    doc.getMap('board').set('refused', 1);
    latest().fireClose(SyncCloseCode.updateRejected, 'too-many-objects');
    syncAfter(70);
    expect(resets).toHaveLength(1);
    expect(timings).toEqual([{ ms: 50, reconnect: false }]);

    const [reset] = resets;
    if (!reset) throw new Error('no reset');
    start(reset.doc, { receiveOnly: reset.receiveOnly, status: reset.status });
    syncAfter(20);

    expect(timings).toEqual([
      { ms: 50, reconnect: false },
      { ms: 20, reconnect: true },
    ]);
  });
});
