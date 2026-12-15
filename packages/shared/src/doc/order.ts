import { generateNKeysBetween } from 'fractional-indexing';
import type * as Y from 'yjs';
import { getObjectsMap, getObjectsSorted, LOCAL_ORIGIN } from './read';
import { zKeySchema } from './schema';

/** Lowest and highest valid z keys on the board. Reads only `z`, so it stays cheap. */
function zBounds(doc: Y.Doc): { min: string | null; max: string | null } {
  let min: string | null = null;
  let max: string | null = null;
  getObjectsMap(doc).forEach((map) => {
    const z = map.get('z');
    if (typeof z !== 'string' || !zKeySchema.safeParse(z).success) return;
    if (min === null || z < min) min = z;
    if (max === null || z > max) max = z;
  });
  return { min, max };
}

/** `count` z keys above every object on the board, ascending. */
export function frontKeys(doc: Y.Doc, count: number): string[] {
  return generateNKeysBetween(zBounds(doc).max, null, count);
}

function restack(doc: Y.Doc, ids: readonly string[], toFront: boolean, origin: unknown): void {
  const wanted = new Set(ids);
  const moving = getObjectsSorted(doc).filter((object) => wanted.has(object.id));
  if (moving.length === 0) return;
  const { min, max } = zBounds(doc);
  const keys = toFront
    ? generateNKeysBetween(max, null, moving.length)
    : generateNKeysBetween(null, min, moving.length);
  const objects = getObjectsMap(doc);
  doc.transact(() => {
    moving.forEach((object, i) => objects.get(object.id)?.set('z', keys[i]));
  }, origin);
}

/** Moves the objects above everything else, keeping their order among themselves. */
export function bringToFront(doc: Y.Doc, ids: readonly string[], origin: unknown = LOCAL_ORIGIN) {
  restack(doc, ids, true, origin);
}

/** Moves the objects below everything else, keeping their order among themselves. */
export function sendToBack(doc: Y.Doc, ids: readonly string[], origin: unknown = LOCAL_ORIGIN) {
  restack(doc, ids, false, origin);
}
