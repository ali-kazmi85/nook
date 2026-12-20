import * as Y from 'yjs';
import { deleteObjects, updateObject } from './objects';
import { getObjectsMap, getObjectText, META_KEY } from './read';
import { docOfClient, exchange, addNotes } from './testFixtures';
import { editObjectText } from './text';

/** Seeded concurrent Yjs histories, for the property tests of the ADR-011 splitter. */

/** A small seeded PRNG (mulberry32), so failures reproduce. */
export function seededRandom(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * One random edit of `doc`'s notes, as a participant makes them: a new note, a prop
 * replaced 1..4 times in a row, text inserted or deleted, the note deleted, or moved.
 */
function edit(doc: Y.Doc, rand: () => number, noteLength: number) {
  const ids = [...getObjectsMap(doc).keys()];
  const id = ids[Math.floor(rand() * ids.length)];
  const op = rand();
  if (id === undefined || op < 0.2) {
    addNotes(doc, [Math.floor(rand() * noteLength)]);
  } else if (op < 0.5) {
    const prop = (['color', 'x', 'y', 'w'] as const)[Math.floor(rand() * 4)] ?? 'x';
    for (let n = 0; n < 1 + Math.floor(rand() * 4); n++) {
      const colors = ['peach', 'sky', 'sage', 'butter'] as const;
      updateObject(doc, id, {
        [prop]: prop === 'color' ? colors[(n + Math.floor(rand() * 4)) % 4] : 50 + n,
      });
    }
  } else if (op < 0.75) {
    const text = getObjectText(doc, id);
    if (text && text.length > 3 && rand() < 0.5) {
      editObjectText(doc, id, {
        index: Math.floor(rand() * (text.length - 2)),
        remove: 2,
        insert: '',
      });
    } else editObjectText(doc, id, { index: 0, remove: 0, insert: 'ab' });
  } else if (op < 0.85) deleteObjects(doc, [id]);
  else updateObject(doc, id, { x: 50 + Math.floor(rand() * 500) });
}

export interface ConcurrentHistoryOptions {
  /** Bytes of meta strings the server gains after the client forks, to pass one frame. */
  bulk?: number;
  /**
   * The chance, per step, that the client takes in some writer's state as it is then,
   * so it holds a prefix of that writer's history that the writer goes on from.
   */
  midSync?: number;
}

/**
 * A server, and a client forked from it, after 1–3 writers and the client edited the
 * same notes concurrently (with occasional exchanges between writers); the server then
 * takes in every writer, the client none of them (or, in some seeds, one, at the end
 * or along the way), so the client's state isn't a prefix of the server's.
 */
export function concurrentHistory(
  rand: () => number,
  noteLength: number,
  { bulk = 0, midSync = 0 }: ConcurrentHistoryOptions = {},
): { server: Y.Doc; client: Y.Doc } {
  const fork = (doc: Y.Doc, clientId: number) => {
    const copy = docOfClient(clientId);
    Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
    return copy;
  };
  const server = docOfClient(1);
  addNotes(
    server,
    Array.from({ length: 6 }, () => Math.floor(rand() * noteLength)),
  );
  const client = fork(server, 99);
  const meta = server.getMap(META_KEY);
  for (let i = 0; i * 10_000 < bulk; i++) meta.set(`filler-${i}`, 'm'.repeat(10_000));
  const writers = Array.from({ length: 1 + Math.floor(rand() * 3) }, (_, i) =>
    fork(server, 10 + i),
  );
  const pick = () => writers[Math.floor(rand() * writers.length)] ?? server;
  for (let step = 0; step < 30; step++) {
    const writer = pick();
    edit(writer, rand, noteLength);
    if (rand() < 0.15) exchange(writer, pick());
    if (rand() < 0.3) edit(client, rand, noteLength);
    if (midSync > 0 && rand() < midSync) {
      Y.applyUpdate(client, Y.encodeStateAsUpdate(pick(), Y.encodeStateVector(client)));
    }
  }
  for (const writer of writers)
    Y.applyUpdate(server, Y.encodeStateAsUpdate(writer, Y.encodeStateVector(server)));
  // Not with `bulk`: a writer's state holds it, and the diff would fit one frame again.
  if (bulk === 0 && rand() < 0.3)
    Y.applyUpdate(client, Y.encodeStateAsUpdate(writers[0] ?? server));
  return { server, client };
}
