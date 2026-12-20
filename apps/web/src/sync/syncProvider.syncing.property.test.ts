import { HEARTBEAT_FRAME, SyncCloseCode, SyncMessage, type ConnectionStatus } from '@nook/shared';
import * as encoding from 'lib0/encoding';
import * as prng from 'lib0/prng';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Awareness, encodeAwarenessUpdate } from 'y-protocols/awareness';
import * as syncProtocol from 'y-protocols/sync';
import * as Y from 'yjs';
import { FakeEnvironment, FakeSocket, syncFrame } from './fakeSync';
import { SYNCING_FOR_MS, SyncProvider } from './syncProvider';

/**
 * Generated runs of everything a socket and the browser can do around a first download
 * (issue 242): the gateway's frames of every kind (its step 1, step 2 pieces, a whole step 2,
 * one that doesn't sync per issue 224, unreadable frames, heartbeat replies, presence), drops,
 * rotations, the network going and coming, and time passing by every scale from a tick
 * to past the heartbeat. After each step the status agrees with what happened:
 * - Offline whenever the browser is offline;
 * - Live whenever the current socket is open and its whole step 2 is in;
 * - Syncing only on an open socket not synced, whose gateway sent a sync frame in the
 *   last `SYNCING_FOR_MS`, and never Reconnecting while that holds;
 * - never Live from a step 2 that didn't sync, until a whole one came.
 */

const SEEDS = 300;
const STEPS = 40;
const EVENTS = [
  'open',
  'step1',
  'piece',
  'step2',
  'foreignStep2',
  'garbage',
  'heartbeat',
  'presence',
  'drop',
  'rotate',
  'offline',
  'online',
  'tick',
  'wait',
  'longWait',
] as const;
type Event = (typeof EVENTS)[number];

/** Whether `read` gets through its bytes without throwing. */
function decodes(read: () => unknown): boolean {
  try {
    read();
    return true;
  } catch {
    return false;
  }
}

function frameOf(type: number, write: (e: encoding.Encoder) => void): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, type);
  write(encoder);
  return encoding.toUint8Array(encoder);
}

describe('SyncProvider: Syncing over generated runs (issue 242)', () => {
  let warn: ReturnType<typeof vi.spyOn>;
  let error: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'],
    });
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    warn.mockRestore();
    error.mockRestore();
    vi.useRealTimers();
  });

  it(`keeps the status true to the socket over ${SEEDS} seeds × ${STEPS} events`, () => {
    const seen = new Set<string>();
    for (let seed = 1; seed <= SEEDS; seed++) {
      const gen = prng.create(seed);
      const doc = new Y.Doc();
      const awareness = new Awareness(doc);
      const environment = new FakeEnvironment();
      const sockets: FakeSocket[] = [];
      const server = new Y.Doc();
      const updates: Uint8Array[] = [];
      server.on('update', (update: Uint8Array) => updates.push(update));
      for (let i = 0; i < 12; i++) server.getMap('board').set(`k${i}`, prng.word(gen, 1, 30));
      const other = new Y.Doc();
      other.getMap('board').set('o', 1);
      const peer = new Awareness(new Y.Doc());
      peer.setLocalState({ name: 'peer' });

      const provider = new SyncProvider({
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
        random: () => prng.real53(gen),
      });
      // The time of the gateway's last sync frame on each socket, and the sockets synced.
      const lastSyncFrame = new Map<FakeSocket, number>();
      const synced = new Set<FakeSocket>();
      const failedStep2 = new Set<FakeSocket>();
      // A step 2 is checked against the gateway's step 1 on its socket (issue 224).
      const hadStep1 = new Set<FakeSocket>();
      let pieceAt = 0;
      const statuses: (ConnectionStatus | null)[] = [];
      provider.subscribe(() => statuses.push(provider.getStatus()));

      const alive = (s: FakeSocket | undefined): s is FakeSocket =>
        s !== undefined && s.readyState === 1 && s.closedWith === null;

      const trace: Event[] = [];
      for (let step = 0; step < STEPS; step++) {
        const event = prng.oneOf(gen, [...EVENTS]);
        trace.push(event);
        const socket = sockets.at(-1);
        const now = () => performance.now();
        switch (event) {
          case 'open':
            if (socket && socket.readyState === 0 && socket.closedWith === null) socket.open();
            break;
          case 'step1':
            if (alive(socket)) {
              socket.receive(syncFrame((e) => syncProtocol.writeSyncStep1(e, server)));
              hadStep1.add(socket);
              if (!synced.has(socket)) lastSyncFrame.set(socket, now());
            }
            break;
          case 'piece':
            if (alive(socket)) {
              const update = updates[pieceAt % updates.length] ?? new Uint8Array();
              pieceAt += 1;
              socket.receive(syncFrame((e) => syncProtocol.writeUpdate(e, update)));
              if (!synced.has(socket)) lastSyncFrame.set(socket, now());
            }
            break;
          case 'step2':
          case 'foreignStep2': {
            if (!alive(socket) || synced.has(socket)) break;
            if (event === 'foreignStep2' && !hadStep1.has(socket)) break;
            const step2 =
              event === 'step2'
                ? syncFrame((e) => syncProtocol.writeSyncStep2(e, server, Y.encodeStateVector(doc)))
                : syncFrame((e) => syncProtocol.writeSyncStep2(e, other, new Uint8Array([0])));
            socket.receive(step2);
            // Synced if it kept the socket; dropped (4400) if it didn't bring the
            // gateway's step-1 state (issue 224), which a readable junk step 1 can skew.
            if (socket.closedWith === null) synced.add(socket);
            else {
              failedStep2.add(socket);
              expect(socket.closedWith).toBe(SyncCloseCode.invalidMessage);
            }
            break;
          }
          case 'garbage':
            if (alive(socket)) {
              // Unreadable evidence only ever pushes toward failure: an update or step 1
              // Yjs can't read, or an unknown sync message type, drops the socket.
              const kind = prng.oneOf(gen, ['update', 'step1', 'type'] as const);
              const payload = prng.uint8Array(gen, prng.int32(gen, 0, 12));
              const wasSynced = synced.has(socket);
              let readable = false;
              if (kind === 'update') readable = decodes(() => Y.decodeUpdate(payload));
              if (kind === 'step1') readable = decodes(() => Y.decodeStateVector(payload));
              socket.receive(
                kind === 'type'
                  ? Uint8Array.of(SyncMessage.sync, prng.int32(gen, 3, 127), ...payload)
                  : syncFrame((e) => {
                      encoding.writeVarUint(
                        e,
                        kind === 'update'
                          ? syncProtocol.messageYjsUpdate
                          : syncProtocol.messageYjsSyncStep1,
                      );
                      encoding.writeVarUint8Array(e, payload);
                    }),
              );
              if (readable && !wasSynced) {
                expect(socket.closedWith).toBeNull();
                lastSyncFrame.set(socket, now());
                if (kind === 'step1') hadStep1.add(socket);
              } else if (kind === 'update' && wasSynced) {
                // Once synced, an update goes through y-protocols as before: one it
                // can't apply is logged, and the socket stays.
                expect(socket.closedWith).toBeNull();
              } else if (!readable) {
                expect(socket.closedWith).toBe(SyncCloseCode.invalidMessage);
              }
            }
            break;
          case 'heartbeat':
            if (alive(socket)) socket.receive(HEARTBEAT_FRAME);
            break;
          case 'presence':
            if (alive(socket)) {
              const update = encodeAwarenessUpdate(peer, [peer.clientID]);
              socket.receive(
                frameOf(SyncMessage.awareness, (e) => encoding.writeVarUint8Array(e, update)),
              );
            }
            break;
          case 'drop':
            if (socket && socket.readyState !== 3) socket.fireClose(1006);
            break;
          case 'rotate':
            if (socket && socket.readyState !== 3) socket.fireClose(SyncCloseCode.rotate);
            break;
          case 'offline':
            environment.goOffline();
            break;
          case 'online':
            environment.goOnline();
            break;
          case 'tick':
            vi.advanceTimersByTime(prng.int32(gen, 1, 1_500));
            break;
          case 'wait':
            vi.advanceTimersByTime(prng.int32(gen, 1_500, 12_000));
            break;
          case 'longWait':
            vi.advanceTimersByTime(prng.int32(gen, 12_000, 40_000));
            break;
        }

        const status = provider.getStatus();
        const current = sockets.at(-1);
        const open = alive(current);
        const isSynced = open && synced.has(current);
        const sentAt = open ? lastSyncFrame.get(current) : undefined;
        const underWay =
          open && !isSynced && sentAt !== undefined && now() - sentAt < SYNCING_FOR_MS;
        const context = `seed ${seed}: ${trace.join(' ')} / ${statuses.join(',')} / ${sockets.map((x) => `${x.readyState}:${x.closedWith}`).join(',')}`;
        seen.add(`${event}:${status}`);
        if (!environment.online) expect(status, context).toBe('offline');
        else if (isSynced) expect(status, context).toBe('live');
        if (status === 'syncing') expect(underWay, context).toBe(true);
        if (underWay && environment.online) expect(status, context).not.toBe('reconnecting');
        if (open && failedStep2.has(current) && !synced.has(current)) {
          expect(status, context).not.toBe('live');
        }
      }
      provider.destroy();
      awareness.destroy();
      peer.destroy();
    }
    // The runs reached Syncing, and left it every way.
    for (const reached of ['piece:syncing', 'step1:syncing', 'step2:live', 'drop:reconnecting']) {
      expect(seen, reached).toContain(reached);
    }
    expect([...seen].some((s) => s.endsWith(':offline'))).toBe(true);
  });
});
