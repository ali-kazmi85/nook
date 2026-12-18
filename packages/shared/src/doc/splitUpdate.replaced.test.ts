import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { createObject, updateObject } from './objects';
import { getObjectsMap, LOCAL_ORIGIN } from './read';
import type { NewBoardObject, ObjectPatch } from './schema';
import { copyOf, expectSplitsApply, longestReplacedRun, penStroke, sticky } from './splitTesting';
import { newObjects } from './testFixtures';

/**
 * A prop replaced several times in a row by one client: Yjs merges the replaced
 * values into one struct whose content is gone (#147, QA round 2). Every piece must
 * still leave the object with every prop, wherever the cuts fall.
 */

type Edit = (doc: Y.Doc, id: string) => void;

const patch =
  (...patches: ObjectPatch[]): Edit =>
  (doc, id) => {
    for (const p of patches) updateObject(doc, id, p);
  };

/** Replaces a note's text with a new Y.Text, as only a modified client would. */
const newText =
  (...texts: string[]): Edit =>
  (doc, id) => {
    for (const text of texts) {
      doc.transact(() => getObjectsMap(doc).get(id)?.set('text', new Y.Text(text)), LOCAL_ORIGIN);
    }
  };

interface Case {
  name: string;
  object: NewBoardObject;
  /** Edits made one after another. */
  first: Edit;
  /** The edit, after other work, that replaces the last of `first`. */
  last: Edit;
  /** The longest run of replaced values `first` leaves merged in one struct. */
  merges: number;
}

const cases: Case[] = [
  {
    name: 'recolored twice',
    object: sticky('note'),
    first: patch({ color: 'peach' }, { color: 'sky' }),
    last: patch({ color: 'sage' }),
    merges: 2,
  },
  {
    name: 'recolored three times',
    object: sticky('note'),
    first: patch({ color: 'peach' }, { color: 'sky' }, { color: 'sage' }),
    last: patch({ color: 'peach' }),
    merges: 3,
  },
  {
    name: 'moved along x twice',
    object: sticky('note'),
    first: patch({ x: 100 }, { x: 200 }),
    last: patch({ x: 300 }),
    merges: 2,
  },
  {
    name: 'moved twice',
    object: sticky('note'),
    first: patch({ x: 100, y: 100 }, { x: 200, y: 200 }),
    last: patch({ x: 300, y: 300 }),
    merges: 1,
  },
  {
    name: 'resized in width twice',
    object: sticky('note'),
    first: patch({ w: 220 }, { w: 240 }),
    last: patch({ w: 260 }),
    merges: 2,
  },
  {
    name: 'resized twice',
    object: sticky('note'),
    first: patch({ w: 220, h: 220 }, { w: 240, h: 240 }),
    last: patch({ w: 260, h: 260 }),
    merges: 1,
  },
  {
    name: 'a line’s points replaced four times',
    object: newObjects.line,
    first: patch(
      { points: [0, 0, 10, 10] },
      { points: [0, 0, 20, 20] },
      { points: [0, 0, 30, 30] },
      { points: [0, 0, 40, 40] },
    ),
    last: patch({ points: [0, 0, 50, 50] }),
    merges: 4,
  },
  {
    name: 'a note’s text replaced twice',
    object: sticky('note'),
    first: newText('one', 'two'),
    last: newText('three'),
    // Each text's characters follow it, so the replaced texts don't merge.
    merges: 1,
  },
];

/**
 * A history around `edit`: the object on the gateway or made offline; `first`, then
 * strokes, then `last`, in one session or in a later one with another client id.
 */
function history(
  { object, first, last }: Case,
  where: 'gateway' | 'offline',
  ids: number[],
  strokes = 3,
) {
  const server = new Y.Doc();
  server.clientID = 5;
  const held = where === 'gateway' ? createObject(server, object) : '';
  const [a = 0, b] = ids;
  const one = copyOf(server, a);
  const id = held || createObject(one, object);
  first(one, id);
  for (let i = 0; i < strokes; i++) createObject(one, penStroke(i));
  const two = b === undefined ? one : copyOf(one, b);
  last(two, id);
  createObject(two, penStroke(99));
  return { server, doc: two };
}

describe('props replaced several times in a row', () => {
  for (const c of cases) {
    for (const where of ['gateway', 'offline'] as const) {
      for (const ids of [[100], [100, 200], [200, 100]]) {
        it(`${c.name}, on an object from the ${where}, sessions ${ids.join(' then ')}`, () => {
          const { server, doc } = history(c, where, ids);
          expect(longestReplacedRun(doc)).toBeGreaterThanOrEqual(c.merges);
          // One piece per struct, then one stroke per piece: either way a cut falls
          // between the run and the value that replaces it.
          for (const pieceBytes of [1, 20_000]) {
            const counts = expectSplitsApply(server, doc, { pieceBytes });
            expect(counts.stepTwo).toBeGreaterThan(2);
            expect(counts.live).toBeGreaterThan(2);
          }
        });
      }
    }
  }

  it('the gateway already has the first of the run: the cut falls inside it', () => {
    const server = new Y.Doc();
    server.clientID = 5;
    const note = createObject(server, sticky('note'));
    const doc = copyOf(server, 100);
    updateObject(doc, note, { color: 'peach' });
    // The gateway took the first recolor, then the connection dropped.
    Y.applyUpdate(server, Y.encodeStateAsUpdate(doc, Y.encodeStateVector(server)));
    updateObject(doc, note, { color: 'sky' });
    updateObject(doc, note, { color: 'sage' });
    for (let i = 0; i < 3; i++) createObject(doc, penStroke(i));
    updateObject(doc, note, { color: 'butter' });
    expect(longestReplacedRun(doc)).toBeGreaterThanOrEqual(3);

    for (const pieceBytes of [1, 20_000]) expectSplitsApply(server, doc, { pieceBytes });
  });

  it('a concurrent value from someone else, already on the gateway, wins or loses', () => {
    for (const ids of [[100], [3], [100, 200]]) {
      const server = new Y.Doc();
      server.clientID = 5;
      const note = createObject(server, sticky('note'));
      const bob = copyOf(server, 50);
      const doc = copyOf(server, ids[0]);
      updateObject(doc, note, { color: 'peach' });
      updateObject(doc, note, { color: 'sky' });
      for (let i = 0; i < 3; i++) createObject(doc, penStroke(i));
      const last = ids[1] === undefined ? doc : copyOf(doc, ids[1]);
      updateObject(last, note, { color: 'sage' });
      updateObject(bob, note, { color: 'peach' });
      updateObject(bob, note, { x: 400 });
      Y.applyUpdate(server, Y.encodeStateAsUpdate(bob, Y.encodeStateVector(server)));

      expectSplitsApply(server, last, { pieceBytes: 1 });
    }
  });

  it('QA’s repro: recolor twice, 1.4 MB of strokes, recolor again, at the default size', () => {
    const recolor = cases[0];
    if (!recolor) throw new Error('no case');
    for (const ids of [[100], [100, 200], [200, 100]]) {
      const { server, doc } = history(recolor, 'gateway', ids, 40);
      const counts = expectSplitsApply(server, doc);
      expect(counts.stepTwo).toBeGreaterThan(1);
    }
  });
});
