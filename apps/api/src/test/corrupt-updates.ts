import { getObjectsMap } from '@nook/shared';
import * as Y from 'yjs';
import { applies, mergeSkippingCorrupt, parses } from '../db/merge';
import { addNote } from './board';

/**
 * Every single-byte corruption of `update`, in a fixed order: each bit flipped, then each
 * byte set to 0xff, then to 0x00. Deterministic for given bytes.
 */
export function* corruptions(update: Uint8Array): Generator<Uint8Array> {
  for (let bit = 0; bit < update.length * 8; bit++) {
    const copy = update.slice();
    copy[bit >> 3] = (copy[bit >> 3] as number) ^ (1 << (bit & 7));
    yield copy;
  }
  for (const value of [0xff, 0x00]) {
    for (let i = 0; i < update.length; i++) {
      if (update[i] === value) continue;
      const copy = update.slice();
      copy[i] = value;
      yield copy;
    }
  }
}

/** Whether `update` applies merged after `context` (alone when `context` is empty). */
export function appliesAfter(context: Uint8Array[], update: Uint8Array): boolean {
  return applies(context.length === 0 ? update : Y.mergeUpdates([...context, update]));
}

/**
 * The first corruption of `update` that parses but doesn't apply, merged after each of
 * `contexts` (alone for an empty context): the rows #145 is about.
 */
function unappliable(update: Uint8Array, contexts: Uint8Array[][] = [[]]): Uint8Array {
  for (const bytes of corruptions(update)) {
    if (parses(bytes) && contexts.every((context) => !appliesAfter(context, bytes))) return bytes;
  }
  throw new Error('no single-byte corruption of this update parses but fails to apply');
}

/**
 * A sticky note added to `state` by a fresh client, corrupted so it parses but fails to
 * apply, alone and after `state`. Its own client, so leaving it out leaves no gap.
 */
export function unappliableNote(state: Uint8Array, text: string): Uint8Array {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, state);
  const before = Y.encodeStateVector(doc);
  addNote(doc, text);
  return unappliable(Y.encodeStateAsUpdate(doc, before), [[], [state]]);
}

/** Adds a sticky-shaped object with a fixed id, so generated boards are reproducible. */
export function addFixedNote(doc: Y.Doc, id: string, text: string): void {
  doc.transact(() => {
    const map = new Y.Map<unknown>();
    map.set('type', 'sticky');
    map.set('x', id.length);
    map.set('text', new Y.Text(text));
    getObjectsMap(doc).set(id, map);
  });
}

/** A client id no generated session uses (they take small ids). */
export const BOGUS_CLIENT = 0x7fff_0001;

/**
 * A crafted bogus pending struct: a note by a client the board never saw, at clock > 0,
 * like a bit flip in a row's client id or clock. Its clocks below never arrive.
 */
export function bogusStruct(client = BOGUS_CLIENT): Uint8Array {
  const doc = new Y.Doc();
  doc.clientID = client;
  addNote(doc, 'never stored');
  const before = Y.encodeStateVector(doc);
  addNote(doc, 'bogus');
  return Y.encodeStateAsUpdate(doc, before);
}

/** A crafted bogus pending deletion: client 99's clocks 3 and 4, which no row creates. */
export function bogusDelete(client = 99): Uint8Array {
  // A V1 update with no structs and one delete range; every number is one varuint byte.
  return new Uint8Array([0, 1, client, 1, 3, 2]);
}

/** Whether a doc built from `update` holds pending structs or deletions. */
export function leavesPending(update: Uint8Array): boolean {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, update);
  return doc.store.pendingStructs !== null || doc.store.pendingDs !== null;
}

/**
 * A bit flip of `rows[at]` that parses, applies after the rows before it, is kept by the
 * merge of every row, and leaves content pending there: a corrupted row that yjs takes.
 */
export function pendingFlip(rows: Uint8Array[], at: number): Uint8Array | null {
  const before = rows.slice(0, at);
  for (const bytes of corruptions(rows[at] as Uint8Array)) {
    if (!parses(bytes) || !appliesAfter(before, bytes)) continue;
    const all = [...before, bytes, ...rows.slice(at + 1)];
    const result = mergeSkippingCorrupt(
      [],
      all.map((update, i) => ({ seq: i + 1, update })),
    );
    if (result?.corrupt.length === 0 && leavesPending(result.update)) return bytes;
  }
  return null;
}
