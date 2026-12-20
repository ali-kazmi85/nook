import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { createObject, deleteObjects, getObjectsMap, updateObject } from '@nook/shared';
import { covers, mergeSkippingCorrupt } from './merge';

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
 * A board edited by 1–3 clients (gc on, like the browser) through a server whose rows are
 * `log`. An online client sends each local update as a row and pulls the server's state
 * now and then, so edits between pulls are concurrent (two clients can delete the same
 * object or text). An offline client sends nothing; on reconnect it sends one batched row,
 * `encodeStateAsUpdate(doc, serverStateVector)`, which can hold GC structs (content it
 * created and deleted while offline) and carries its whole delete set, other clients'
 * deletions included, then pulls. `log` is in arrival order: a causal order, like the
 * rows of `board_updates`.
 */
function session(seed: number) {
  const { random, pick } = generator(seed);
  const docs = Array.from({ length: 1 + pick(3) }, (_, i) => {
    const doc = new Y.Doc();
    doc.clientID = 1 + i + 4 * seed;
    return doc;
  });
  const online = docs.map(() => true);
  const log: Uint8Array[] = [];
  /** Indexes in `log` of reconnect rows. */
  const reconnects: number[] = [];
  const shapes = { reconnect: 0, gcStructs: 0, othersDeletions: 0 };
  docs.forEach((doc, i) => {
    doc.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin !== REMOTE && online[i]) log.push(update);
    });
  });
  const pull = (doc: Y.Doc) => {
    const server = Y.mergeUpdates(log);
    Y.applyUpdate(doc, Y.diffUpdate(server, Y.encodeStateVector(doc)), REMOTE);
  };
  const ops = new Map<Op, number>();
  for (let step = 0, steps = 10 + pick(13); step < steps; step++) {
    const c = pick(docs.length);
    const doc = docs[c] as Y.Doc;
    const roll = random();
    if (roll < 0.2) {
      if (online[c]) {
        online[c] = false;
        continue;
      }
      const row = Y.encodeStateAsUpdate(doc, Y.encodeStateVectorFromUpdate(Y.mergeUpdates(log)));
      const { structs, ds } = Y.decodeUpdate(row);
      shapes.reconnect += 1;
      if (structs.some((struct) => struct instanceof Y.GC)) shapes.gcStructs += 1;
      if ([...ds.clients.keys()].some((client) => client !== doc.clientID)) {
        shapes.othersDeletions += 1;
      }
      reconnects.push(log.length);
      log.push(row);
      online[c] = true;
      pull(doc);
      continue;
    }
    if (roll < 0.35 && online[c]) {
      pull(doc);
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
  return { log, reconnects, shapes, ops, random, pick };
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
    const seen = { covered: 0, missing: 0, missingDeletesOnly: 0, missingReconnect: 0 };
    const shapes = { reconnect: 0, gcStructs: 0, othersDeletions: 0 };
    const ops = new Map<Op, number>();
    for (let seed = 1; seed <= 150; seed++) {
      const { log, reconnects, shapes: made, ops: used, random } = session(seed);
      used.forEach((n, op) => ops.set(op, (ops.get(op) ?? 0) + n));
      for (const key of Object.keys(shapes) as (keyof typeof shapes)[]) shapes[key] += made[key];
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
          if (!covered && reconnects.some((r) => j <= r && r < i)) seen.missingReconnect += 1;
        }
      }
    }
    expect(seen.covered).toBeGreaterThan(1000);
    expect(seen.missing).toBeGreaterThan(1000);
    // Prefixes whose missing rows hold deletions only: what the struct measures can't see.
    expect(seen.missingDeletesOnly).toBeGreaterThan(200);
    for (const op of OPS) expect(ops.get(op) ?? 0, op).toBeGreaterThan(100);
    // Reconnect batches, with GC structs and other clients' deletions, are among the rows.
    expect(shapes.reconnect).toBeGreaterThan(100);
    expect(shapes.gcStructs).toBeGreaterThan(10);
    expect(shapes.othersDeletions).toBeGreaterThan(10);
    expect(seen.missingReconnect).toBeGreaterThan(1000);
  }, 60_000);

  it("every compaction's snapshot covers its previous generation plus the rows between", () => {
    const seen = { checks: 0, staleMissing: 0, staleMissingDeletesOnly: 0 };
    for (let seed = 1; seed <= 300; seed++) {
      const { log, pick } = session(seed);
      const rows = log.map((update, i) => ({ seq: i + 1, update }));
      // Like repository.ts: a board's first snapshot has the empty update as its previous.
      let previous = Y.mergeUpdates([]);
      let previousUpto = 0;
      let snapshot: Uint8Array | null = null;
      let upto = 0;
      for (let cut = 1 + pick(3); cut <= rows.length + 3; cut += 1 + pick(4)) {
        const end = Math.min(cut, rows.length);
        if (snapshot) {
          const between = rows.slice(previousUpto, upto);
          const expected = mergeSkippingCorrupt([previous], between)?.update as Uint8Array;
          expect(covers(snapshot, expected), `seed ${seed}, compaction at ${end}`).toBe(true);
          // The snapshot put back to its previous generation: trusted only if nothing is lost.
          const stale = covers(previous, expected);
          expect(stale, `seed ${seed}, stale at ${end}`).toBe(holds(previous, expected));
          seen.checks += 1;
          if (!stale) seen.staleMissing += 1;
          if (!stale && between.every((r) => deleteOnly(r.update))) {
            seen.staleMissingDeletesOnly += 1;
          }
        }
        const next = mergeSkippingCorrupt(snapshot ? [snapshot] : [], rows.slice(upto, end));
        previous = snapshot ?? previous;
        previousUpto = upto;
        snapshot = next?.update as Uint8Array;
        upto = end;
      }
    }
    expect(seen.checks).toBeGreaterThan(800);
    expect(seen.staleMissing).toBeGreaterThan(500);
    expect(seen.staleMissingDeletesOnly).toBeGreaterThan(30);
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
    expect(seen.alsoDeletedElsewhere).toBeGreaterThan(100);
    // A dropped text deletion inside an object deleted later is still reported missing.
    expect(seen.impliedByParent).toBeGreaterThan(25);
  }, 60_000);
});
