import { createObject, deleteObjects, getObjectsMap, updateObject } from '@nook/shared';
import * as Y from 'yjs';

const REMOTE = Symbol('remote');

/** Seeded LCG, so a failing seed can be rerun. */
export function generator(seed: number) {
  let state = seed;
  const random = () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return state / 2_147_483_648;
  };
  const pick = (n: number) => Math.floor(random() * n);
  return { random, pick };
}

export type Op = 'create' | 'replace' | 'delete' | 'text-insert' | 'text-delete' | 'text-replace';
export const OPS: Op[] = [
  'create',
  'replace',
  'delete',
  'text-insert',
  'text-delete',
  'text-replace',
];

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
export function session(seed: number) {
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
