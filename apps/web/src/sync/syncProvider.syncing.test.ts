import { HEARTBEAT_FRAME, SyncCloseCode, type ConnectionStatus } from '@nook/shared';
import * as encoding from 'lib0/encoding';
import * as prng from 'lib0/prng';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Awareness } from 'y-protocols/awareness';
import * as syncProtocol from 'y-protocols/sync';
import * as Y from 'yjs';
import { RECONNECT_MAX_MS } from './backoff';
import { FakeEnvironment, FakeSocket, syncFrame } from './fakeSync';
import { HEARTBEAT_TIMEOUT_MS } from './heartbeat';
import {
  MAX_QUIET_FAILURES,
  RECONNECTING_AFTER_MS,
  RECONNECTING_AFTER_ROTATION_MS,
  SYNCING_FOR_MS,
  SyncProvider,
  type SyncResume,
} from './syncProvider';

/**
 * A long first download says Syncing, not Reconnecting, while the gateway's sync frames
 * keep arriving on the open socket (issue 242), and never hides a failure: a stall, a drop,
 * a step 2 that doesn't sync (issue 224) and the browser going offline still show.
 */

/** A board the gateway holds, written in `count` transactions, and each one's update. */
function serverBoard(count: number): { server: Y.Doc; updates: Uint8Array[] } {
  const server = new Y.Doc();
  const updates: Uint8Array[] = [];
  server.on('update', (update: Uint8Array) => updates.push(update));
  for (let i = 0; i < count; i++) server.getMap('board').set(`k${i}`, 'x'.repeat(40));
  return { server, updates };
}

/** The gateway's sync step 1 frame. */
const step1 = (server: Y.Doc) => syncFrame((e) => syncProtocol.writeSyncStep1(e, server));

/** The gateway's last step 2 for a client holding `doc`: what it still lacks. */
const step2 = (server: Y.Doc, doc: Y.Doc) =>
  syncFrame((e) => syncProtocol.writeSyncStep2(e, server, Y.encodeStateVector(doc)));

/** A step 2 that doesn't sync (issue 224): the whole state of a doc unrelated to the gateway's. */
function foreignStep2(): Uint8Array {
  const other = new Y.Doc();
  other.getMap('board').set('o', 1);
  const frame = syncFrame((e) => syncProtocol.writeSyncStep2(e, other, new Uint8Array([0])));
  other.destroy();
  return frame;
}

/**
 * Update payloads Yjs can't read (review of issue 242): a gateway sending these must
 * never hold the status on Syncing. Random bytes from a fixed seed, so a failure repeats.
 */
const UNREADABLE: { name: string; payload: () => Uint8Array }[] = [
  { name: 'zero-length ([0x00, 0x02, 0x00])', payload: () => new Uint8Array() },
  { name: 'a lone zero byte', payload: () => Uint8Array.of(0) },
  { name: 'all 0xff', payload: () => new Uint8Array(16).fill(0xff) },
  {
    name: 'a real update missing its last byte',
    payload: () => {
      const doc = new Y.Doc();
      doc.getMap('board').set('a', 'x'.repeat(30));
      return Y.encodeStateAsUpdate(doc).slice(0, -1);
    },
  },
  ...[1, 2, 3, 4, 5, 6].map((seed) => ({
    name: `random bytes, seed ${seed}`,
    payload: () => {
      const gen = prng.create(seed);
      // Starting with 0xff, so no seed happens to spell a valid empty update.
      return Uint8Array.of(0xff, ...prng.uint8Array(gen, prng.int32(gen, 1, 24)));
    },
  })),
];

describe('SyncProvider: Syncing while a first download is under way (issue 242)', () => {
  let doc: Y.Doc;
  let awareness: Awareness;
  let environment: FakeEnvironment;
  let sockets: FakeSocket[];
  let provider: SyncProvider;
  let statuses: (ConnectionStatus | null)[];
  let server: Y.Doc;
  let updates: Uint8Array[];
  let warn: ReturnType<typeof vi.spyOn>;
  const latest = () => {
    const socket = sockets.at(-1);
    if (!socket) throw new Error('no socket');
    return socket;
  };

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
      onReset: () => undefined,
      random: () => 1,
      ...(resumed && { resumed }),
    });
    provider.subscribe(() => statuses.push(provider.getStatus()));
  }

  /** A step 2 piece before the last (issue 152): a sync update with the board's `i`-th write. */
  const piece = (i: number) =>
    syncFrame((e) => syncProtocol.writeUpdate(e, updates[i] ?? new Uint8Array()));

  /** Waits out the longest backoff: the next socket is created. */
  function waitForSocket(count: number) {
    vi.advanceTimersByTime(RECONNECT_MAX_MS);
    expect(sockets).toHaveLength(count);
  }

  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'],
    });
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    doc = new Y.Doc();
    awareness = new Awareness(doc);
    environment = new FakeEnvironment();
    sockets = [];
    statuses = [];
    ({ server, updates } = serverBoard(20));
  });

  afterEach(() => {
    provider.destroy();
    awareness.destroy();
    warn.mockRestore();
    vi.useRealTimers();
  });

  it('says Syncing, not Reconnecting, while the step 1 and pieces keep coming past the grace, then Live', () => {
    start();
    const socket = latest();
    socket.open();
    socket.receive(step1(server));
    vi.advanceTimersByTime(RECONNECTING_AFTER_MS);
    expect(provider.getStatus()).toBe('syncing');
    // 19 pieces 5 s apart: 95 s in all, well past one Syncing window.
    for (let i = 0; i < 19; i++) {
      vi.advanceTimersByTime(5_000);
      socket.receive(piece(i));
      expect(provider.getStatus()).toBe('syncing');
    }
    expect(doc.getMap('board').size).toBe(19);
    socket.receive(step2(server, doc));
    expect(provider.getStatus()).toBe('live');
    expect(statuses).toEqual(['syncing', 'live']);
    expect(socket.closedWith).toBeNull();
  });

  it('says Reconnecting until the gateway’s first sync frame, then Syncing', () => {
    start();
    const socket = latest();
    socket.open();
    vi.advanceTimersByTime(RECONNECTING_AFTER_MS);
    expect(provider.getStatus()).toBe('reconnecting');
    socket.receive(HEARTBEAT_FRAME);
    expect(provider.getStatus()).toBe('reconnecting');
    socket.receive(step1(server));
    expect(provider.getStatus()).toBe('syncing');
    socket.receive(step2(server, doc));
    expect(statuses).toEqual(['reconnecting', 'syncing', 'live']);
  });

  it('shows no Syncing for a load that goes Live within the grace', () => {
    start();
    const socket = latest();
    socket.open();
    socket.receive(step1(server));
    socket.receive(piece(0));
    vi.advanceTimersByTime(RECONNECTING_AFTER_MS - 1);
    socket.receive(step2(server, doc));
    vi.advanceTimersByTime(SYNCING_FOR_MS);
    expect(statuses).toEqual(['live']);
  });

  it('turns back to Reconnecting 25 s after the last sync frame, though heartbeat replies still come', () => {
    expect(SYNCING_FOR_MS).toBe(HEARTBEAT_TIMEOUT_MS);
    start();
    const socket = latest();
    socket.open();
    socket.receive(step1(server));
    socket.receive(piece(0));
    vi.advanceTimersByTime(RECONNECTING_AFTER_MS);
    for (let waited = RECONNECTING_AFTER_MS; waited < SYNCING_FOR_MS - 1; waited += 1_000) {
      vi.advanceTimersByTime(Math.min(1_000, SYNCING_FOR_MS - 1 - waited));
      socket.receive(HEARTBEAT_FRAME);
    }
    expect(provider.getStatus()).toBe('syncing');
    vi.advanceTimersByTime(1);
    expect(provider.getStatus()).toBe('reconnecting');
    expect(socket.closedWith).toBeNull();
    // More of the step 2 after all: under way again.
    socket.receive(piece(1));
    expect(provider.getStatus()).toBe('syncing');
    socket.receive(step2(server, doc));
    expect(statuses).toEqual(['syncing', 'reconnecting', 'syncing', 'live']);
  });

  it('says Reconnecting at once when the socket drops mid-download, and Offline after 3 more failures', () => {
    start();
    const first = latest();
    first.open();
    first.receive(step1(server));
    vi.advanceTimersByTime(RECONNECTING_AFTER_MS);
    first.receive(piece(0));
    expect(provider.getStatus()).toBe('syncing');
    first.fireClose(1006);
    expect(provider.getStatus()).toBe('reconnecting');
    // Each later socket gets some way into its download before it goes too.
    for (let attempt = 2; attempt <= MAX_QUIET_FAILURES + 1; attempt++) {
      waitForSocket(attempt);
      const socket = latest();
      socket.open();
      socket.receive(step1(server));
      expect(provider.getStatus()).toBe('syncing');
      socket.fireClose(1006);
      expect(provider.getStatus()).toBe(attempt > MAX_QUIET_FAILURES ? 'offline' : 'reconnecting');
    }
    // A download under way on the next socket doesn't hide the failures.
    waitForSocket(MAX_QUIET_FAILURES + 2);
    latest().open();
    latest().receive(step1(server));
    latest().receive(piece(1));
    expect(provider.getStatus()).toBe('offline');
    latest().receive(step2(server, doc));
    expect(provider.getStatus()).toBe('live');
    expect(statuses.filter((s) => s === 'live')).toHaveLength(1);
  });

  it('says Reconnecting once the heartbeat gives up on a download gone silent (4408)', () => {
    start();
    const socket = latest();
    socket.open();
    socket.receive(step1(server));
    vi.advanceTimersByTime(RECONNECTING_AFTER_MS);
    socket.receive(piece(0));
    vi.advanceTimersByTime(HEARTBEAT_TIMEOUT_MS);
    expect(socket.closedWith).toBe(SyncCloseCode.deadSocket);
    expect(provider.getStatus()).toBe('reconnecting');
    expect(statuses).toEqual(['syncing', 'reconnecting']);
  });

  it('never says Live for a step 2 that doesn’t sync (issue 224), and turns Offline when it keeps coming', () => {
    start();
    for (let attempt = 1; attempt <= MAX_QUIET_FAILURES + 2; attempt++) {
      if (attempt > 1) waitForSocket(attempt);
      const socket = latest();
      socket.open();
      socket.receive(step1(server));
      if (attempt === 1) vi.advanceTimersByTime(RECONNECTING_AFTER_MS);
      socket.receive(piece(0));
      socket.receive(foreignStep2());
      expect(socket.closedWith).toBe(SyncCloseCode.invalidMessage);
      expect(provider.getStatus()).toBe(attempt > MAX_QUIET_FAILURES ? 'offline' : 'reconnecting');
    }
    expect(statuses).not.toContain('live');
    expect(statuses.at(-1)).toBe('offline');
    // Offline from the fourth failure on: Syncing never replaced it.
    expect(statuses.slice(statuses.indexOf('offline'))).toEqual(['offline']);
  });

  it('says Offline when the browser goes offline mid-download', () => {
    start();
    const socket = latest();
    socket.open();
    socket.receive(step1(server));
    vi.advanceTimersByTime(RECONNECTING_AFTER_MS);
    expect(provider.getStatus()).toBe('syncing');
    environment.goOffline();
    expect(provider.getStatus()).toBe('offline');
    vi.advanceTimersByTime(SYNCING_FOR_MS);
    expect(statuses).toEqual(['syncing', 'offline']);
  });

  it('stays Live through frames after the sync and a rotation whose reconnect syncs in the longer grace', () => {
    start();
    const socket = latest();
    socket.open();
    socket.receive(step1(server));
    socket.receive(step2(server, doc));
    const timers = vi.getTimerCount();
    socket.receive(piece(0));
    socket.receive(step1(server));
    expect(statuses).toEqual(['live']);
    // No Syncing timer for a synced socket.
    expect(vi.getTimerCount()).toBe(timers);
    socket.fireClose(SyncCloseCode.rotate);
    const next = latest();
    next.open();
    next.receive(step1(server));
    vi.advanceTimersByTime(RECONNECTING_AFTER_ROTATION_MS - 1);
    next.receive(step2(server, doc));
    vi.advanceTimersByTime(SYNCING_FOR_MS);
    expect(statuses).toEqual(['live']);
  });

  it('leaves no Syncing timer behind once Live, after a drop, or after destroy', () => {
    // The awareness's own check runs throughout.
    const idle = vi.getTimerCount();
    // Baseline: the timers of a socket that synced without a sync frame before its step 2.
    start();
    latest().open();
    latest().receive(step2(server, doc));
    const synced = vi.getTimerCount();
    provider.destroy();
    expect(vi.getTimerCount()).toBe(idle);

    sockets = [];
    start();
    latest().open();
    latest().receive(step1(server));
    latest().receive(piece(0));
    latest().receive(step2(server, new Y.Doc()));
    expect(provider.getStatus()).toBe('live');
    expect(vi.getTimerCount()).toBe(synced);
    provider.destroy();

    sockets = [];
    start();
    latest().open();
    latest().receive(step1(server));
    const syncing = vi.getTimerCount();
    latest().fireClose(1006);
    // The heartbeat's two timers and the Syncing one go; the reconnect's comes.
    expect(vi.getTimerCount()).toBe(syncing - 2);
    provider.destroy();

    sockets = [];
    start();
    latest().open();
    latest().receive(step1(server));
    provider.destroy();
    expect(vi.getTimerCount()).toBe(idle);
  });

  describe.each(UNREADABLE)('an unreadable update frame: $name', ({ payload }) => {
    it('never counts as progress: the socket drops, and repeated every 2 s for 60 s it ends Offline', () => {
      const frame = () =>
        syncFrame((e) => {
          encoding.writeVarUint(e, syncProtocol.messageYjsUpdate);
          encoding.writeVarUint8Array(e, payload());
        });
      start();
      const first = latest();
      first.open();
      first.receive(step1(server));
      vi.advanceTimersByTime(RECONNECTING_AFTER_MS);
      expect(provider.getStatus()).toBe('syncing');
      first.receive(frame());
      expect(first.closedWith).toBe(SyncCloseCode.invalidMessage);
      expect(provider.getStatus()).toBe('reconnecting');
      // A gateway that keeps sending step 1s and unreadable updates, never a step 2.
      for (let t = 0; t < 60_000; t += 2_000) {
        vi.advanceTimersByTime(2_000);
        const socket = latest();
        if (socket.readyState === 0) {
          socket.open();
          socket.receive(step1(server));
        }
        if (socket.readyState === 1 && socket.closedWith === null) socket.receive(frame());
        // Each socket's step 1 is readable, but the update after it drops the socket.
        expect(provider.getStatus()).not.toBe('syncing');
      }
      expect(provider.getStatus()).toBe('offline');
      expect(statuses).not.toContain('live');
    });
  });

  it.each([
    { mode: 'answering it', resumed: undefined },
    { mode: 'receive-only, so not answering it', resumed: { receiveOnly: true, status: null } },
  ])(
    'drops the socket for a step 1 whose state vector can’t be read, with no Syncing ($mode)',
    ({ resumed }) => {
      start(resumed);
      const socket = latest();
      socket.open();
      vi.advanceTimersByTime(RECONNECTING_AFTER_MS);
      socket.receive(
        syncFrame((e) => {
          encoding.writeVarUint(e, syncProtocol.messageYjsSyncStep1);
          encoding.writeVarUint8Array(e, Uint8Array.of(2, 1, 1));
        }),
      );
      expect(socket.closedWith).toBe(SyncCloseCode.invalidMessage);
      expect(statuses).toEqual(['reconnecting']);
    },
  );

  it('still counts a readable update, as a piece', () => {
    start();
    const socket = latest();
    socket.open();
    vi.advanceTimersByTime(RECONNECTING_AFTER_MS);
    socket.receive(piece(0));
    expect(socket.closedWith).toBeNull();
    expect(provider.getStatus()).toBe('syncing');
    expect(doc.getMap('board').get('k0')).toBe('x'.repeat(40));
  });
});
