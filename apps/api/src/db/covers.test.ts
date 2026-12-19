import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { createObject, deleteObjects, getObjectsMap, updateObject } from '@nook/shared';
import { covers } from './merge';

const REMOTE = Symbol('remote');

/** A V1 update with no structs and `ranges` ([clock, len]) as one client's delete set. */
function deletesOnly(client: number, ranges: [number, number][]): Uint8Array {
  // Every number here is under 128, so each varuint is one byte.
  return new Uint8Array([0, 1, client, ranges.length, ...ranges.flat()]);
}

describe('covers compares delete sets range by range (#211)', () => {
  // later's delete set as stored, earlier's, and whether later covers earlier.
  const CASES: [string, [number, number][], [number, number][], boolean][] = [
    ['equal ranges', [[2, 4]], [[2, 4]], true],
    ['a range inside a larger one', [[0, 10]], [[3, 2]], true],
    [
      'a range split across two adjacent ones',
      [
        [2, 2],
        [4, 2],
      ],
      [[2, 4]],
      true,
    ],
    [
      'adjacent ranges stored out of order',
      [
        [4, 2],
        [2, 2],
      ],
      [[2, 4]],
      true,
    ],
    [
      'overlapping ranges stored out of order',
      [
        [4, 4],
        [2, 3],
      ],
      [[2, 6]],
      true,
    ],
    [
      'a range across a gap',
      [
        [2, 2],
        [5, 2],
      ],
      [[2, 5]],
      false,
    ],
    ['a range running past the end', [[2, 2]], [[2, 3]], false],
    ['a range starting before', [[2, 2]], [[1, 2]], false],
    [
      'several ranges, each inside one',
      [
        [0, 2],
        [4, 2],
        [8, 2],
      ],
      [
        [0, 1],
        [5, 1],
        [8, 2],
      ],
      true,
    ],
    [
      'several ranges, the last in a gap',
      [
        [0, 2],
        [4, 2],
        [8, 2],
      ],
      [
        [0, 1],
        [6, 2],
      ],
      false,
    ],
    ['no deletions at all', [], [[2, 1]], false],
    ['nothing to delete', [], [], true],
  ];

  it.each(CASES)('%s', (_, later, earlier, expected) => {
    expect(covers(deletesOnly(7, later), deletesOnly(7, earlier))).toBe(expected);
  });

  it("another client's deletion is not covered", () => {
    expect(covers(deletesOnly(7, [[0, 9]]), deletesOnly(8, [[0, 1]]))).toBe(false);
  });
});

/** Seeded LCG, so a failing seed can be rerun. */
function generator(seed: number) {
  let state = seed;
  const random = () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return state / 2_147_483_648;
  };
  const pick = (n: number) => Math.floor(random() * n);
  return { random, pick };
}

type Op = 'create' | 'replace' | 'delete' | 'text-insert' | 'text-delete' | 'text-replace';
const OPS: Op[] = ['create', 'replace', 'delete', 'text-insert', 'text-delete', 'text-replace'];

/**
 * A board edited by 1–3 clients that sync now and then, so edits between syncs are
 * concurrent (two clients can delete the same object or text). Returns every local
 * update in the order it was made: a causal order, like the rows of `board_updates`.
 */
function session(seed: number) {
  const { random, pick } = generator(seed);
  const docs = Array.from({ length: 1 + pick(3) }, (_, i) => {
    const doc = new Y.Doc();
    doc.clientID = 1 + i + 4 * seed;
    return doc;
  });
  const log: Uint8Array[] = [];
  for (const doc of docs) {
    doc.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin !== REMOTE) log.push(update);
    });
  }
  const ops = new Map<Op, number>();
  for (let step = 0, steps = 6 + pick(9); step < steps; step++) {
    const doc = docs[pick(docs.length)] as Y.Doc;
    if (docs.length > 1 && random() < 0.25) {
      const other = docs[pick(docs.length)] as Y.Doc;
      Y.applyUpdate(other, Y.encodeStateAsUpdate(doc, Y.encodeStateVector(other)), REMOTE);
      continue;
    }
    const ids = [...getObjectsMap(doc).keys()];
    const op: Op = ids.length === 0 ? 'create' : (OPS[pick(OPS.length)] as Op);
    const id = ids[pick(ids.length)] as string;
    const text = getObjectsMap(doc).get(id)?.get('text') as Y.Text | undefined;
    if (op === 'create') {
      createObject(doc, {
        type: 'sticky',
        x: step,
        y: 0,
        w: 200,
        h: 200,
        rotation: 0,
        text: `note ${step}`,
        color: 'butter',
        fontSize: 16,
      });
    } else if (op === 'replace') {
      // Each replacement is its own update; each deletes the value it replaces.
      for (let k = 1 + pick(4); k > 0; k--) updateObject(doc, id, { x: 1000 * step + k });
    } else if (op === 'delete') {
      deleteObjects(doc, [id]);
    } else if (text) {
      const at = pick(text.length + 1);
      const len = Math.min(1 + pick(3), text.length - at);
      if (op === 'text-insert') text.insert(at, `e${step}`);
      else if (len === 0) continue;
      else if (op === 'text-delete') text.delete(at, len);
      else {
        doc.transact(() => {
          text.delete(at, len);
          text.insert(at, `r${step}`);
        });
      }
    }
    ops.set(op, (ops.get(op) ?? 0) + 1);
  }
  return { log, ops, random, pick };
}

/** A doc's state (state vector and delete set) after applying `update`. */
function docState(update: Uint8Array) {
  const doc = new Y.Doc({ gc: false });
  Y.applyUpdate(doc, update);
  return Y.snapshot(doc);
}

/**
 * The oracle: merging `earlier` into `later` changes neither the structs a doc holds (its
 * state vector) nor the update's own delete set. Deletions count as the update records
 * them: a doc also treats an object's children as deleted once the object is, but a
 * merge that dropped a row deleting one of those children has still lost that row.
 */
function holds(later: Uint8Array, earlier: Uint8Array): boolean {
  const both = Y.mergeUpdates([later, earlier]);
  const ds = (update: Uint8Array) => Y.mergeDeleteSets([Y.decodeUpdate(update).ds]);
  return (
    Y.equalSnapshots(
      Y.createSnapshot(Y.createDeleteSet(), docState(later).sv),
      Y.createSnapshot(Y.createDeleteSet(), docState(both).sv),
    ) && Y.equalDeleteSets(ds(later), ds(both))
  );
}

/** Whether a doc built from `later` looks the same with `earlier` applied too. */
const sameDoc = (later: Uint8Array, earlier: Uint8Array) =>
  Y.equalSnapshots(docState(later), docState(Y.mergeUpdates([later, earlier])));

const deleteOnly = (update: Uint8Array) => Y.decodeUpdate(update).structs.length === 0;

describe('covers over generated sessions (#211)', () => {
  it('agrees with the oracle for every pair of prefixes, merged in any order', () => {
    const seen = { covered: 0, missing: 0, missingDeletesOnly: 0 };
    const ops = new Map<Op, number>();
    for (let seed = 1; seed <= 150; seed++) {
      const { log, ops: used, random } = session(seed);
      used.forEach((n, op) => ops.set(op, (ops.get(op) ?? 0) + n));
      const prefix = (n: number) =>
        Y.mergeUpdates(log.slice(0, n).sort(() => (random() < 0.5 ? -1 : 1)));
      for (let i = 0; i <= log.length; i++) {
        for (let j = 0; j <= log.length; j++) {
          const later = prefix(j);
          const earlier = prefix(i);
          const covered = covers(later, earlier);
          expect(covered, `seed ${seed}, prefixes ${j} over ${i}`).toBe(holds(later, earlier));
          // Never covered while a doc would still change: no content is ever lost.
          if (covered) expect(sameDoc(later, earlier), `seed ${seed}`).toBe(true);
          if (covered) seen.covered += 1;
          else seen.missing += 1;
          if (!covered && log.slice(j, i).every(deleteOnly)) seen.missingDeletesOnly += 1;
        }
      }
    }
    expect(seen.covered).toBeGreaterThan(1000);
    expect(seen.missing).toBeGreaterThan(1000);
    // Prefixes whose missing rows hold deletions only: what the struct measures can't see.
    expect(seen.missingDeletesOnly).toBeGreaterThan(200);
    for (const op of OPS) expect(ops.get(op) ?? 0, op).toBeGreaterThan(100);
  }, 60_000);

  it('a merge that leaves out delete-only rows covers them only when another row deletes the same', () => {
    const seen = { lost: 0, alsoDeletedElsewhere: 0, impliedByParent: 0 };
    for (let seed = 1; seed <= 300; seed++) {
      const { log, pick } = session(seed);
      const all = Y.mergeUpdates(log);
      const deletes = log.flatMap((u, i) => (deleteOnly(u) ? [i] : []));
      if (deletes.length === 0) continue;
      const dropSets = [...deletes.map((i) => [i]), deletes.filter(() => pick(2) === 0), deletes];
      for (const drop of dropSets) {
        const later = Y.mergeUpdates(log.filter((_, i) => !drop.includes(i)));
        const covered = covers(later, all);
        expect(covered, `seed ${seed}, dropping rows ${drop.join(',')}`).toBe(holds(later, all));
        if (covered) expect(sameDoc(later, all), `seed ${seed}`).toBe(true);
        if (covered && drop.length > 0) seen.alsoDeletedElsewhere += 1;
        if (!covered) seen.lost += 1;
        if (!covered && sameDoc(later, all)) seen.impliedByParent += 1;
      }
    }
    expect(seen.lost).toBeGreaterThan(500);
    // Concurrent clients deleting the same object or text: dropping one copy loses nothing.
    expect(seen.alsoDeletedElsewhere).toBeGreaterThan(10);
    // A dropped text deletion inside an object deleted later is still reported missing.
    expect(seen.impliedByParent).toBeGreaterThan(40);
  }, 60_000);
});
