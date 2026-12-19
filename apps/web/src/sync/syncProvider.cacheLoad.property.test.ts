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

const SEEDS = 150;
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
  /** Every change, in the order it was made, each by one of 1–3 clients. */
  updates: Uint8Array[];
  full: Y.Doc;
  ops: string[];
}

/**
 * 6–20 changes by 1–3 clients, each seeing the others' changes before its next:
 * creates, a prop replaced 1–4 times in a row, deletes, text inserts and deletions.
 */
function randomHistory(seed: number): History {
  const rng = random(seed);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(rng() * items.length)] as T;
  const clients = Array.from({ length: 1 + Math.floor(rng() * 3) }, (_, i) => docOfClient(i + 1));
  const full = docOfClient(99);
  const updates: Uint8Array[] = [];
  const ops: string[] = [];
  const steps = 6 + Math.floor(rng() * 15);
  for (let step = 0; step < steps; step++) {
    const doc = pick(clients);
    const objects = getObjectsMap(doc);
    const ids = [...objects.keys()];
    const op = ids.length === 0 ? 'create' : pick(['create', 'replace', 'delete', 'text']);
    const before = Y.encodeStateVector(doc);
    if (op === 'create') {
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
        if (text.length > 0 && rng() < 0.4) text.delete(0, Math.ceil(rng() * text.length));
        else
          text.insert(
            Math.floor(rng() * (text.length + 1)),
            'é'.repeat(1 + Math.floor(rng() * 30)),
          );
      }
      ops.push(`${doc.clientID}:text`);
    }
    const update = Y.encodeStateAsUpdate(doc, before);
    updates.push(update);
    for (const other of [...clients, full]) if (other !== doc) Y.applyUpdate(other, update);
  }
  return { updates, full, ops };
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
  let awareness: Awareness;
  let sockets: FakeSocket[];
  let provider: SyncProvider | null;

  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'],
    });
    sockets = [];
    provider = null;
  });

  afterEach(() => {
    provider?.destroy();
    awareness.destroy();
    vi.useRealTimers();
  });

  function run(history: History, held: number, timing: Timing, editAfter: boolean) {
    const server = docOfClient(100);
    for (const update of history.updates.slice(0, held)) Y.applyUpdate(server, update);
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
    const loadCache = () => Y.applyUpdate(doc, Y.mergeUpdates(history.updates), CACHE);

    socket.open();
    if (timing === 'before step 1') loadCache();
    socket.receive(syncFrame((e) => syncProtocol.writeSyncStep1(e, server)));
    if (timing === 'between steps') loadCache();
    socket.receive(syncFrame((e) => syncProtocol.writeSyncStep2(e, server)));
    if (timing === 'after sync') loadCache();
    if (editAfter) addNotes(doc, [12]);
    vi.advanceTimersByTime(1_000);

    const sent = docUpdates(socket);
    expect(sent.filter((update) => resends(update, serverState))).toEqual([]);
    applySent(socket, server);
    expect(server.getMap('objects').toJSON()).toEqual(doc.getMap('objects').toJSON());
    expect(Y.encodeStateVector(server)).toEqual(Y.encodeStateVector(doc));
    const objects = doc.getMap('objects').toJSON();
    for (const [id, object] of Object.entries(history.full.getMap('objects').toJSON())) {
      expect(objects[id]).toEqual(object);
    }
  }

  for (let seed = 1; seed <= SEEDS; seed++) {
    it(`seed ${seed}: the gateway gets the whole board and nothing it held`, () => {
      const history = randomHistory(seed);
      const rng = random(seed * 7919);
      const held = Math.floor(rng() * (history.updates.length + 1));
      const timing = TIMINGS[seed % TIMINGS.length] ?? 'between steps';
      const editAfter = rng() < 0.5;
      try {
        run(history, held, timing, editAfter);
      } catch (error) {
        throw new Error(
          `held ${held}/${history.updates.length}, ${timing}, edit after: ${editAfter}, ops ${history.ops.join(' ')}`,
          { cause: error },
        );
      }
    });
  }
});
