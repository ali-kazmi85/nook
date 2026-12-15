import { nanoid } from 'nanoid';
import * as Y from 'yjs';
import { MAX_OBJECTS } from './limits';
import { frontKeys } from './order';
import { compareObjects, getObject, getObjectsMap, LOCAL_ORIGIN, type ObjectMap } from './read';
import {
  boardObjectSchema,
  type BoardObject,
  type NewBoardObject,
  isPatchableKey,
  type ObjectPatch,
} from './schema';

export type BoardDocErrorReason = 'too-many-objects' | 'invalid-object';

/** Thrown before any change is made, so a rejected call leaves the doc untouched. */
export class BoardDocError extends Error {
  constructor(readonly reason: BoardDocErrorReason) {
    super(`Board doc: ${reason}`);
    this.name = 'BoardDocError';
  }
}

/** How far a duplicate is shifted from its source, in canvas units. */
export const DUPLICATE_OFFSET = { x: 16, y: 16 } as const;

function validate(candidate: unknown): BoardObject {
  const result = boardObjectSchema.safeParse(candidate);
  if (!result.success) throw new BoardDocError('invalid-object');
  return result.data;
}

function assertRoom(doc: Y.Doc, adding: number): void {
  if (getObjectsMap(doc).size + adding > MAX_OBJECTS) throw new BoardDocError('too-many-objects');
}

function toObjectMap(object: BoardObject): ObjectMap {
  const map: ObjectMap = new Y.Map();
  for (const [key, value] of Object.entries(object)) {
    if (key === 'id') continue;
    map.set(key, key === 'text' ? new Y.Text(String(value)) : value);
  }
  return map;
}

/** Adds an object on top of the stack and returns its new id. */
export function createObject(
  doc: Y.Doc,
  input: NewBoardObject,
  origin: unknown = LOCAL_ORIGIN,
): string {
  assertRoom(doc, 1);
  const [z] = frontKeys(doc, 1);
  const object = validate({ ...input, id: nanoid(), z });
  doc.transact(() => getObjectsMap(doc).set(object.id, toObjectMap(object)), origin);
  return object.id;
}

/**
 * Sets the given props on one object. Only changed props are written, so concurrent
 * edits to other props survive. Returns false if the object does not exist.
 * Throws for keys outside `PatchableKey` (id, type, z, text) and for stroke points,
 * which are immutable once committed (ADR-002).
 */
export function updateObject(
  doc: Y.Doc,
  id: string,
  patch: ObjectPatch,
  origin: unknown = LOCAL_ORIGIN,
): boolean {
  const current = getObject(doc, id);
  const map = getObjectsMap(doc).get(id);
  if (!current || !map) return false;
  const keys = Object.keys(patch);
  if (!keys.every(isPatchableKey) || (current.type === 'stroke' && keys.includes('points'))) {
    throw new BoardDocError('invalid-object');
  }
  const changes = Object.entries(patch).filter(
    ([key, value]) => value !== undefined && value !== current[key as keyof BoardObject],
  );
  validate({ ...current, ...Object.fromEntries(changes) });
  if (changes.length === 0) return true;
  doc.transact(() => changes.forEach(([key, value]) => map.set(key, value)), origin);
  return true;
}

/** Removes the objects and returns how many existed. */
export function deleteObjects(
  doc: Y.Doc,
  ids: readonly string[],
  origin: unknown = LOCAL_ORIGIN,
): number {
  const objects = getObjectsMap(doc);
  const existing = [...new Set(ids)].filter((id) => objects.has(id));
  if (existing.length === 0) return 0;
  doc.transact(() => existing.forEach((id) => objects.delete(id)), origin);
  return existing.length;
}

/**
 * Copies the objects, shifted by `offset`, on top of the stack in their original
 * relative order. Returns the new ids in the order of `ids`; missing ids are skipped.
 */
export function duplicateObjects(
  doc: Y.Doc,
  ids: readonly string[],
  offset: { x: number; y: number } = DUPLICATE_OFFSET,
  origin: unknown = LOCAL_ORIGIN,
): string[] {
  const sources = [...new Set(ids)].flatMap((id) => getObject(doc, id) ?? []);
  if (sources.length === 0) return [];
  assertRoom(doc, sources.length);
  const byZ = [...sources].sort(compareObjects);
  const keys = frontKeys(doc, sources.length);
  const copies = sources.map((source) =>
    validate({
      ...source,
      id: nanoid(),
      x: source.x + offset.x,
      y: source.y + offset.y,
      z: keys[byZ.indexOf(source)],
    }),
  );
  const objects = getObjectsMap(doc);
  doc.transact(() => copies.forEach((copy) => objects.set(copy.id, toObjectMap(copy))), origin);
  return copies.map((copy) => copy.id);
}
