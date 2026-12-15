import * as Y from 'yjs';
import { boardObjectSchema, TEXT_OBJECT_TYPES, type BoardObject } from './schema';

/** Origin of every transaction made by this client. `Y.UndoManager` tracks only it (ADR-005). */
export const LOCAL_ORIGIN = Symbol('nook.local');

export const OBJECTS_KEY = 'objects';
export const META_KEY = 'meta';

export type ObjectMap = Y.Map<unknown>;

export function getObjectsMap(doc: Y.Doc): Y.Map<ObjectMap> {
  return doc.getMap<ObjectMap>(OBJECTS_KEY);
}

/** A Y.Text holding only unformatted characters: no subclass, embeds or attributes. */
function isPlainYText(value: unknown): value is Y.Text {
  if (!(value instanceof Y.Text) || value.constructor !== Y.Text) return false;
  const delta: { insert: unknown; attributes?: unknown }[] = value.toDelta();
  return delta.every((op) => typeof op.insert === 'string' && op.attributes === undefined);
}

/** Parses one stored object. Returns null for anything that does not match the schema. */
export function parseObjectMap(id: string, map: unknown): BoardObject | null {
  if (!(map instanceof Y.Map)) return null;
  const type: unknown = map.get('type');
  for (const [key, value] of map.entries()) {
    if (key !== 'text' && value instanceof Y.AbstractType) return null;
  }
  const hasYText = isPlainYText(map.get('text'));
  if (typeof type === 'string' && TEXT_OBJECT_TYPES.has(type as BoardObject['type']) !== hasYText) {
    return null;
  }
  const result = boardObjectSchema.safeParse({ ...map.toJSON(), id });
  return result.success ? result.data : null;
}

export function getObject(doc: Y.Doc, id: string): BoardObject | null {
  return parseObjectMap(id, getObjectsMap(doc).get(id));
}

/** The live Y.Text of a sticky, text or shape label, for binding to an editor. */
export function getObjectText(doc: Y.Doc, id: string): Y.Text | null {
  const text = getObjectsMap(doc).get(id)?.get('text');
  return isPlainYText(text) ? text : null;
}

/** Back-to-front order: by z key, then by id so equal keys still sort the same everywhere. */
export function compareObjects(a: Pick<BoardObject, 'id' | 'z'>, b: Pick<BoardObject, 'id' | 'z'>) {
  if (a.z !== b.z) return a.z < b.z ? -1 : 1;
  if (a.id === b.id) return 0;
  return a.id < b.id ? -1 : 1;
}

/** All valid objects, back to front. Invalid entries are skipped. */
export function getObjectsSorted(doc: Y.Doc): BoardObject[] {
  const objects: BoardObject[] = [];
  getObjectsMap(doc).forEach((map, id) => {
    const object = parseObjectMap(id, map);
    if (object) objects.push(object);
  });
  return objects.sort(compareObjects);
}
