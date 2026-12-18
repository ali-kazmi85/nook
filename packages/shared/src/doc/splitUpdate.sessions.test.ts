import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { MAX_OBJECTS, MAX_TEXT_LENGTH } from './limits';
import { createObject, deleteObjects, updateObject } from './objects';
import { getObjectsMap, getObjectText } from './read';
import {
  applyAll,
  copyOf,
  expectSame,
  expectSplitsApply,
  longestReplacedRun,
  sticky,
} from './splitTesting';
import { splitStateAsUpdate } from './splitUpdate';
import { addNotes, exchange, newObjects } from './testFixtures';

/**
 * Offline work from several sessions (page loads or tabs, each with its own client
 * id) split into pieces (ADR-011): pieces go in an order that depends only on what
 * builds on what, never on client ids, and every one of them validates.
 */

/** Every order of `items`. */
function permutations<T>(items: T[]): T[][] {
  if (items.length <= 1) return [items];
  return items.flatMap((item, i) =>
    permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]),
  );
}

/** A gateway board with notes by two participants who are not in the backlog. */
function gatewayBoard() {
  const server = new Y.Doc();
  server.clientID = 5;
  const [bob = ''] = addNotes(server, [20]);
  const carol = copyOf(server, 6);
  const note = createObject(carol, sticky('carol'));
  createObject(carol, newObjects.line);
  Y.applyUpdate(server, Y.encodeStateAsUpdate(carol, Y.encodeStateVector(server)));
  return { server, bob, carol: note };
}

describe('split order across sessions', () => {
  for (const [first, second] of permutations([100, 200])) {
    it(`two sessions (${first}, then ${second}) editing what the gateway has`, () => {
      const { server, bob, carol } = gatewayBoard();
      const one = copyOf(server, first);
      updateObject(one, bob, { x: 1 });
      const mine = createObject(one, sticky('mine'));
      const two = copyOf(one, second);
      updateObject(two, bob, { x: 2 });
      updateObject(two, mine, { x: 3 });
      getObjectText(two, carol)?.insert(0, 'hi ');

      expectSplitsApply(server, two, { pieceBytes: 1 });
    });
  }

  for (const ids of permutations([100, 200, 300])) {
    it(`three sessions (${ids.join(', ')}) whose work builds on each other, in a chain`, () => {
      const [a = 0, b = 0, c = 0] = ids;
      const { server, bob } = gatewayBoard();
      const tabA = copyOf(server, a);
      const first = createObject(tabA, sticky('a1'));
      const tabB = copyOf(tabA, b);
      updateObject(tabB, first, { x: 10 });
      const second = createObject(tabB, sticky('b1'));
      // Tab A hears from tab B, then builds on its work: A depends on B depends on A.
      exchange(tabA, tabB);
      updateObject(tabA, second, { y: 50 });
      getObjectText(tabA, second)?.insert(2, ' and a');
      const tabC = copyOf(tabA, c);
      deleteObjects(tabC, [first]);
      updateObject(tabC, bob, { color: 'sage' });
      exchange(tabB, tabC);
      updateObject(tabB, second, { x: 99 });
      exchange(tabA, tabB);
      exchange(tabA, tabC);

      expectSplitsApply(server, tabA, { pieceBytes: 1 });
    });
  }
});

const SEEDS = 300;

/** A small, seeded pseudo-random generator (mulberry32), so failures replay. */
function random(seed: number) {
  let state = seed;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n: number) => Math.floor(next() * n);
  const pick = <T>(items: T[]): T | undefined => items[int(items.length)];
  return { next, int, pick };
}

const PROPS: Record<string, readonly string[]> = {
  sticky: ['color', 'x', 'y', 'w', 'h'],
  line: ['points', 'x', 'color'],
  stroke: ['x', 'y', 'color'],
};

/**
 * Replaces one prop of the object two to five times in a row, each a change of its
 * own, so Yjs merges the replaced values into one struct.
 */
function replaceRepeatedly(doc: Y.Doc, id: string, rng: ReturnType<typeof random>) {
  const type = getObjectsMap(doc).get(id)?.get('type');
  const prop = rng.pick([...(PROPS[String(type)] ?? [])]);
  const colors = type === 'sticky' ? ['peach', 'sky', 'sage', 'butter'] : ['clay', 'sage', 'blue'];
  const start = rng.int(400);
  const times = 2 + rng.int(4);
  for (let i = 0; i < times; i++) {
    const value =
      prop === 'color'
        ? colors[(start + i) % colors.length]
        : prop === 'points'
          ? [0, 0, start + i, i]
          : 50 + start + i;
    if (prop) updateObject(doc, id, { [prop]: value });
  }
}

/**
 * A random offline history: two or three sessions with random client ids, starting
 * from the gateway's board or from each other, sometimes hearing from each other,
 * each making random edits through the helpers, among them props replaced several
 * times in a row on the gateway's objects and on new ones. Returns everything merged, as the
 * offline cache ends up holding it.
 */
function randomHistory(seed: number) {
  const rng = random(seed);
  const { server } = gatewayBoard();
  const sessions: Y.Doc[] = [];
  const count = 2 + rng.int(2);
  for (let step = 0; step < 40; step++) {
    const roll = rng.next();
    if (sessions.length === 0 || (sessions.length < count && (roll < 0.1 || step >= 30))) {
      const base = rng.pick(sessions) ?? server;
      sessions.push(copyOf(base, 100 + rng.int(1_000_000)));
      continue;
    }
    const doc = rng.pick(sessions) ?? server;
    const id = rng.pick([...getObjectsMap(doc).keys()]) ?? '';
    if (roll < 0.2) {
      const other = rng.pick(sessions);
      if (other && other !== doc) exchange(doc, other);
    } else if (roll < 0.3) {
      createObject(doc, rng.next() < 0.5 ? sticky(`n${step}`, step) : newObjects.stroke);
    } else if (roll < 0.45) {
      updateObject(doc, id, { x: rng.int(500), y: rng.int(500) });
    } else if (roll < 0.55) {
      const note = getObjectsMap(doc).get(id)?.get('type') === 'sticky';
      updateObject(doc, id, { color: note ? 'peach' : 'clay' });
    } else if (roll < 0.7) {
      // Mostly on what the gateway has, as when one note is recolored again and again.
      const held = [...getObjectsMap(server).keys()].filter((key) => getObjectsMap(doc).has(key));
      replaceRepeatedly(doc, (rng.next() < 0.6 && rng.pick(held)) || id, rng);
    } else if (roll < 0.85) {
      const text = getObjectText(doc, id);
      if (text && rng.next() < 0.5 && text.length > 2) text.delete(rng.int(text.length - 1), 2);
      else text?.insert(0, `t${step}`);
    } else if (getObjectsMap(doc).size > 3) {
      deleteObjects(doc, [id]);
    }
  }
  // Every session leaves some work of its own.
  sessions.forEach((session, i) => createObject(session, sticky(`last ${i}`)));
  const merged = copyOf(server, 3);
  for (const session of sessions) {
    Y.applyUpdate(merged, Y.encodeStateAsUpdate(session, Y.encodeStateVector(merged)));
  }
  return { server, merged };
}

describe('random multi-session offline histories', () => {
  it('replace a prop of an object the gateway has several times in a row in most seeds', () => {
    let merged = 0;
    for (let seed = 1; seed <= SEEDS; seed++) {
      const history = randomHistory(seed);
      const held = new Set(getObjectsMap(history.server).keys());
      if (longestReplacedRun(history.merged, held) >= 2) merged += 1;
    }
    expect(merged).toBeGreaterThan(SEEDS / 2);
  });

  for (let seed = 1; seed <= SEEDS; seed++) {
    it(`seed ${seed}: every piece validates and the end state matches`, () => {
      const { server, merged } = randomHistory(seed);
      expect(Y.decodeStateVector(Y.encodeStateVector(merged)).size).toBeGreaterThanOrEqual(4);
      expectSplitsApply(server, merged, { pieceBytes: 1 + (seed % 3) * 400 });
    });
  }
});

describe('deletions that overflow a piece', () => {
  it('go before the piece’s inserts when the gateway had what they delete: text', () => {
    const server = new Y.Doc();
    const [note = ''] = addNotes(server, [MAX_TEXT_LENGTH]);
    const client = copyOf(server);
    client.transact(() => {
      const text = getObjectText(client, note);
      for (let i = MAX_TEXT_LENGTH - 2; i >= 0; i -= 2) text?.delete(i, 1);
      text?.insert(0, 'z'.repeat(MAX_TEXT_LENGTH / 2));
    });

    const pieces = splitStateAsUpdate(client, Y.encodeStateVector(server), { maxBytes: 8_192 });

    expect(pieces.length).toBeGreaterThan(2);
    applyAll(server, pieces);
    expectSame(server, client);
  });

  it('go before the piece’s inserts when the gateway had what they delete: objects', () => {
    const server = new Y.Doc();
    const ids = addNotes(server, new Array<number>(MAX_OBJECTS).fill(0));
    const client = copyOf(server);
    deleteObjects(
      client,
      ids.filter((_, i) => i % 2 === 0),
    );
    for (let i = 0; i < 3; i++) createObject(client, sticky(`n${i}`));

    const pieces = splitStateAsUpdate(client, Y.encodeStateVector(server), { maxBytes: 4_096 });

    expect(pieces.length).toBeGreaterThan(2);
    applyAll(server, pieces);
    expectSame(server, client);
  });
});

describe('deletions that overflow a piece, of what the piece replaces', () => {
  it('go after the piece’s inserts, so the object keeps its prop', () => {
    const server = new Y.Doc();
    const [note = ''] = addNotes(server, [MAX_TEXT_LENGTH]);
    const client = copyOf(server);
    client.transact(() => {
      const text = getObjectText(client, note);
      for (let i = MAX_TEXT_LENGTH - 2; i >= 0; i -= 2) text?.delete(i, 1);
      updateObject(client, note, { color: 'peach', x: 40 });
    });

    const pieces = splitStateAsUpdate(client, Y.encodeStateVector(server), { maxBytes: 8_192 });

    expect(pieces.length).toBeGreaterThan(2);
    applyAll(server, pieces);
    expectSame(server, client);
  });
});

describe('cost', () => {
  it('splits a 15 MB backlog from three sessions in well under the time it takes to send', () => {
    const server = new Y.Doc();
    let doc = server;
    for (const id of [100, 200, 300]) {
      doc = copyOf(doc, id);
      addNotes(doc, new Array<number>(500).fill(MAX_TEXT_LENGTH));
    }
    const vector = Y.encodeStateVector(server);

    const started = performance.now();
    const pieces = splitStateAsUpdate(doc, vector);
    const elapsed = performance.now() - started;

    expect(pieces.reduce((sum, p) => sum + p.byteLength, 0)).toBeGreaterThan(15_000_000);
    // Sending 15 MB at the paced 1 MB/s takes 11 s or more.
    expect(elapsed).toBeLessThan(2_000);
  });
});
