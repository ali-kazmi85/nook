import { getObjectsMap, SyncMessage } from '@nook/shared';
import { addNotes, docOfClient } from '@nook/shared/test-fixtures';
import * as decoding from 'lib0/decoding';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Awareness } from 'y-protocols/awareness';
import * as syncProtocol from 'y-protocols/sync';
import * as Y from 'yjs';
import { applySent, FakeEnvironment, FakeSocket, syncFrame } from './fakeSync';
import { SyncProvider } from './syncProvider';

/**
 * Generated boards, split between what the gateway already holds and what only the
 * reopened tab's cache has, with the cache load landing before the gateway's step 1,
 * between its step 1 and step 2, or after sync (issue 176): the gateway always ends up
 * with the whole board, and is never sent a struct its step 1 said it had.
 */

const SEEDS = 300;
const CACHE = Symbol('cache');
const COLORS = ['butter', 'peach', 'sky', 'sage', 'lilac'];
const TIMINGS = ['before step 1', 'between steps', 'after sync'] as const;
type Timing = (typeof TIMINGS)[number];

/** A small, seeded pseudo-random generator (mulberry32), so failures replay. */
function random(seed: number) {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface History {
  /** The earlier tab's doc: what its cache holds. */
  alice: Y.Doc;
  /** Every writer's doc at the end, Alice's first. */
  clients: Y.Doc[];
  /** Whole states of random writers, taken at random steps. */
  snapshots: Uint8Array[];
  /** Syncs that merged changes made on both sides without seeing each other. */
  forks: number;
  ops: string[];
}

/** Whether every clock of `a` is at most `b`'s. */
const covers = (b: Map<number, number>, a: Map<number, number>) =>
  [...a].every(([client, clock]) => clock <= (b.get(client) ?? 0));

/**
 * 10–40 steps by 1–4 writers who see each other's changes only now and then: each step
 * is a create, a prop replaced 1–4 times in a row, a delete, a text insert or deletion
 * (often into a note another writer edits too), or one writer catching up on another's
 * changes. So writers fork, and concurrent inserts interleave inside the same text.
 */
function randomHistory(seed: number): History {
  const rng = random(seed);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(rng() * items.length)] as T;
  const clients = Array.from({ length: 1 + Math.floor(rng() * 4) }, (_, i) => docOfClient(i + 1));
  const snapshots: Uint8Array[] = [];
  const ops: string[] = [];
  let forks = 0;
  const steps = 10 + Math.floor(rng() * 31);
  for (let step = 0; step < steps; step++) {
    if (rng() < 0.25) snapshots.push(Y.encodeStateAsUpdate(pick(clients)));
    const doc = pick(clients);
    const objects = getObjectsMap(doc);
    const ids = [...objects.keys()];
    const op =
      ids.length === 0 ? 'create' : pick(['create', 'replace', 'delete', 'text', 'text', 'sync']);
    if (op === 'sync') {
      const from = pick(clients);
      if (from === doc) continue;
      const mine = Y.decodeStateVector(Y.encodeStateVector(doc));
      const theirs = Y.decodeStateVector(Y.encodeStateVector(from));
      if (!covers(mine, theirs) && !covers(theirs, mine)) forks += 1;
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(from, Y.encodeStateVector(doc)));
      ops.push(`${doc.clientID}<${from.clientID}`);
    } else if (op === 'create') {
      addNotes(doc, [Math.floor(rng() * 400)]);
      ops.push(`${doc.clientID}:create`);
    } else if (op === 'replace') {
      const object = objects.get(pick(ids));
      const times = 1 + Math.floor(rng() * 4);
      for (let i = 0; i < times; i++) object?.set('color', pick(COLORS));
      ops.push(`${doc.clientID}:replace×${times}`);
    } else if (op === 'delete') {
      objects.delete(pick(ids));
      ops.push(`${doc.clientID}:delete`);
    } else {
      const text = objects.get(pick(ids))?.get('text');
      if (text instanceof Y.Text) {
        if (text.length > 0 && rng() < 0.4) {
          const at = Math.floor(rng() * text.length);
          text.delete(at, Math.min(text.length - at, 1 + Math.floor(rng() * 5)));
        } else {
          text.insert(
            Math.floor(rng() * (text.length + 1)),
            'é'.repeat(1 + Math.floor(rng() * 30)),
          );
        }
      }
      ops.push(`${doc.clientID}:text`);
    }
  }
  return { alice: clients[0] as Y.Doc, clients, snapshots, forks, ops };
}

/** The doc updates a socket sent (sync step 2s and updates), in order. */
function docUpdates(socket: FakeSocket): Uint8Array[] {
  return socket.sent.flatMap((frame) => {
    const decoder = decoding.createDecoder(frame);
    if (decoding.readVarUint(decoder) !== SyncMessage.sync) return [];
    const step = decoding.readVarUint(decoder);
    return step === syncProtocol.messageYjsSyncStep1 ? [] : [decoding.readVarUint8Array(decoder)];
  });
}

/** Whether `update` holds a struct `stateVector` already covers. */
function resends(update: Uint8Array, stateVector: Uint8Array): boolean {
  const held = Y.decodeStateVector(stateVector);
  return [...Y.parseUpdateMeta(update).from].some(
    ([client, clock]) => clock < (held.get(client) ?? 0),
  );
}

describe('SyncProvider: generated cache loads', () => {
  let doc: Y.Doc;
  let awareness: Awareness | null;
  let sockets: FakeSocket[];
  let provider: SyncProvider | null;

  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'],
    });
    sockets = [];
    provider = null;
    awareness = null;
  });

  afterEach(() => {
    provider?.destroy();
    awareness?.destroy();
    vi.useRealTimers();
  });

  /** Runs a reopened tab whose cache holds Alice's doc against `server`. */
  function run(history: History, server: Y.Doc, remote: Uint8Array | null, timing: Timing) {
    const serverState = Y.encodeStateVector(server);
    doc = docOfClient(50);
    awareness = new Awareness(doc);
    provider = new SyncProvider({
      url: 'ws://nook.test/api/sync/retro',
      doc,
      awareness,
      environment: new FakeEnvironment(),
      onReset: () => undefined,
      createSocket: (url) => {
        const socket = new FakeSocket(url);
        sockets.push(socket);
        return socket;
      },
      random: () => 1,
    });
    const socket = sockets[0];
    if (!socket) throw new Error('no socket');
    const loadCache = () => Y.applyUpdate(doc, Y.encodeStateAsUpdate(history.alice), CACHE);

    socket.open();
    if (timing === 'before step 1') loadCache();
    socket.receive(syncFrame((e) => syncProtocol.writeSyncStep1(e, server)));
    if (remote) {
      // Another participant's change, stored and relayed by the gateway after its step 1.
      Y.applyUpdate(server, remote);
      socket.receive(syncFrame((e) => syncProtocol.writeUpdate(e, remote)));
    }
    if (timing === 'between steps') loadCache();
    socket.receive(syncFrame((e) => syncProtocol.writeSyncStep2(e, server)));
    if (timing === 'after sync') loadCache();
    addNotes(doc, [12]);
    vi.advanceTimersByTime(1_000);

    const sent = docUpdates(socket);
    expect(sent.filter((update) => resends(update, serverState))).toEqual([]);
    applySent(socket, server);
    expect(server.getMap('objects').toJSON()).toEqual(doc.getMap('objects').toJSON());
    expect(Y.encodeStateVector(server)).toEqual(Y.encodeStateVector(doc));
    // Everything Alice's cache held is on the gateway.
    expect(
      covers(
        Y.decodeStateVector(Y.encodeStateVector(server)),
        Y.decodeStateVector(Y.encodeStateVector(history.alice)),
      ),
    ).toBe(true);
  }

  /**
   * The gateway's doc: 0–3 snapshots of random writers, and maybe one writer's whole
   * state, so its state vector is ahead of Alice's for some clients and behind for
   * others. Each piece is a whole state, so it never holds pending structs.
   */
  function serverFor(history: History, rng: () => number): Y.Doc {
    const pick = <T>(items: readonly T[]): T => items[Math.floor(rng() * items.length)] as T;
    const server = docOfClient(100);
    const count = history.snapshots.length === 0 ? 0 : Math.floor(rng() * 4);
    for (let i = 0; i < count; i++) Y.applyUpdate(server, pick(history.snapshots));
    if (rng() < 0.3) Y.applyUpdate(server, Y.encodeStateAsUpdate(pick(history.clients)));
    return server;
  }

  it('the generator forks writers and makes gateway states that are not a prefix of the cache', () => {
    let forked = 0;
    let neither = 0;
    for (let seed = 1; seed <= SEEDS; seed++) {
      const history = randomHistory(seed);
      if (history.forks > 0) forked += 1;
      const server = Y.decodeStateVector(
        Y.encodeStateVector(serverFor(history, random(seed * 7919))),
      );
      const alice = Y.decodeStateVector(Y.encodeStateVector(history.alice));
      if (!covers(server, alice) && !covers(alice, server)) neither += 1;
    }
    expect(forked).toBeGreaterThan(SEEDS / 3);
    expect(neither).toBeGreaterThan(SEEDS / 5);
  });

  for (let seed = 1; seed <= SEEDS; seed++) {
    it(`seed ${seed}: the gateway gets the whole board and nothing it held`, () => {
      const history = randomHistory(seed);
      const rng = random(seed * 7919);
      const server = serverFor(history, rng);
      const others = history.clients.slice(1);
      const remote =
        others.length > 0 && rng() < 0.5
          ? Y.encodeStateAsUpdate(others[Math.floor(rng() * others.length)] as Y.Doc)
          : null;
      const timing = TIMINGS[seed % TIMINGS.length] ?? 'between steps';
      try {
        run(history, server, remote, timing);
      } catch (error) {
        throw new Error(`${timing}, remote: ${remote !== null}, ops ${history.ops.join(' ')}`, {
          cause: error,
        });
      }
    });
  }
});
