import { expect } from 'vitest';
import * as Y from 'yjs';
import { MAX_STROKE_POINTS } from './limits';
import { getObjectsSorted, META_KEY, OBJECTS_KEY } from './read';
import type { NewBoardObject } from './schema';
import { splitDocUpdate, splitStateAsUpdate, type SplitOptions } from './splitUpdate';
import { newObjects } from './testFixtures';
import { applyValidatedUpdate } from './validateUpdate';

/** Helpers for the tests of `splitUpdate.ts`. */

/** A 2,000-point pen stroke, as the pen tool commits one, with pressure if given. */
export function penStroke(seed: number, pressure?: number[]): NewBoardObject {
  const points = Array.from({ length: MAX_STROKE_POINTS * 2 }, (_, i) => seed + i * 0.37);
  return pressure ? { ...newObjects.stroke, points, pressure } : { ...newObjects.stroke, points };
}

/** A copy of `doc`, with a client id of its own: the gateway's doc, or another tab. */
export function copyOf(doc: Y.Doc, clientId?: number): Y.Doc {
  const copy = new Y.Doc();
  if (clientId !== undefined) copy.clientID = clientId;
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
  return copy;
}

/**
 * Applies each piece to `server` the way the gateway does, failing on the first one
 * that it would refuse or that leaves it waiting for something.
 */
export function applyAll(server: Y.Doc, pieces: Uint8Array[]): void {
  pieces.forEach((piece, i) => {
    const stateBytes = Y.encodeStateAsUpdate(server).byteLength;
    const result = applyValidatedUpdate(server, piece, { stateBytes });
    expect({ piece: i, of: pieces.length, result }).toEqual({
      piece: i,
      of: pieces.length,
      result: { ok: true },
    });
  });
}

/** The board as participants see it, plus which items exist and which are deleted. */
export function expectSame(server: Y.Doc, client: Y.Doc): void {
  expect(getObjectsSorted(server)).toEqual(getObjectsSorted(client));
  expect(server.getMap(META_KEY).toJSON()).toEqual(client.getMap(META_KEY).toJSON());
  expect(Y.decodeStateVector(Y.encodeStateVector(server))).toEqual(
    Y.decodeStateVector(Y.encodeStateVector(client)),
  );
  expect(
    Y.equalDeleteSets(
      Y.createDeleteSetFromStructStore(server.store),
      Y.createDeleteSetFromStructStore(client.store),
    ),
  ).toBe(true);
}

export const sticky = (text: string, x = 0): NewBoardObject => ({ ...newObjects.sticky, text, x });

/**
 * Everything `doc` has that `server` lacks, split both ways the provider does: as the
 * step 2 answering the gateway's state vector, and as one update arriving at a live
 * doc that already matched the gateway (the offline cache loading after the sync).
 * Each way must apply piece by piece to the gateway's board and end where applying
 * `doc` whole would. Returns how many pieces each way made.
 */
export function expectSplitsApply(
  server: Y.Doc,
  doc: Y.Doc,
  options: SplitOptions = {},
): { stepTwo: number; live: number } {
  const expected = copyOf(server);
  Y.applyUpdate(expected, Y.encodeStateAsUpdate(doc));

  const stepTwo = splitStateAsUpdate(doc, Y.encodeStateVector(server), options);
  const viaStepTwo = copyOf(server);
  applyAll(viaStepTwo, stepTwo);
  expectSame(viaStepTwo, expected);

  const live = copyOf(server, 7);
  let update: Uint8Array | null = null;
  live.on('update', (u: Uint8Array) => {
    update = u;
  });
  Y.applyUpdate(live, Y.encodeStateAsUpdate(doc, Y.encodeStateVector(server)), 'cache');
  if (!update) throw new Error('no update');
  const pieces = splitDocUpdate(live, update, options);
  const viaUpdate = copyOf(server);
  applyAll(viaUpdate, pieces);
  expectSame(viaUpdate, expected);
  return { stepTwo: stepTwo.length, live: pieces.length };
}

/**
 * The longest run of replaced values of one prop of one object that Yjs merged into a
 * single struct (consecutive replacements by one client), among the objects with ids
 * in `among` if given, so tests can show they produce the shape they are about.
 */
export function longestReplacedRun(doc: Y.Doc, among?: ReadonlySet<string>): number {
  const objects = doc.getMap(OBJECTS_KEY);
  let longest = 0;
  for (const structs of doc.store.clients.values()) {
    for (const struct of structs) {
      if (
        struct instanceof Y.Item &&
        struct.content instanceof Y.ContentDeleted &&
        struct.parentSub !== null &&
        struct.parent instanceof Y.AbstractType &&
        struct.parent._item?.parent === objects &&
        (!among || among.has(struct.parent._item.parentSub ?? ''))
      ) {
        longest = Math.max(longest, struct.length);
      }
    }
  }
  return longest;
}
