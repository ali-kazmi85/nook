import { expect } from 'vitest';
import * as Y from 'yjs';
import { MAX_STROKE_POINTS } from './limits';
import { getObjectsSorted, META_KEY } from './read';
import type { NewBoardObject } from './schema';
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
