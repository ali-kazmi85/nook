import type * as Y from 'yjs';
import { getObject, getObjectsMap, LOCAL_ORIGIN } from './read';

/** The two box shapes. They have the same props, so one can become the other in place. */
export type ShapeKind = 'rect' | 'ellipse';

/**
 * Turns the listed rectangles and ellipses into `kind`, in one transaction, keeping
 * their id, geometry, label and style. Only `type` is written, so concurrent edits to
 * other props survive. Other object types and missing ids are skipped. Returns how
 * many objects changed.
 */
export function setShapeKind(
  doc: Y.Doc,
  ids: readonly string[],
  kind: ShapeKind,
  origin: unknown = LOCAL_ORIGIN,
): number {
  const objects = getObjectsMap(doc);
  const changing = [...new Set(ids)].filter((id) => {
    const type = getObject(doc, id)?.type;
    return (type === 'rect' || type === 'ellipse') && type !== kind;
  });
  if (changing.length === 0) return 0;
  doc.transact(() => changing.forEach((id) => objects.get(id)?.set('type', kind)), origin);
  return changing.length;
}
