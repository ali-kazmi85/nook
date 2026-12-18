import * as Y from 'yjs';

/** A Y.Map or other shared type, for reading its keys' items. */
type KeyedType = Pick<Y.AbstractType<unknown>, '_map'>;

/** What a stroke may never change once it is in the doc (ADR-002, amended by #15). */
export interface StrokeInk {
  points: unknown;
  pressure: unknown;
}

/**
 * The value `map[key]` held before `transaction`, or undefined if it had none. Only
 * valid inside the transaction's observers: Yjs keeps the content of items deleted by
 * the transaction until its observers have run, as it does for `event.changes`.
 * Unlike `event.changes`, this also reads maps the transaction deleted, which fire no
 * events of their own.
 */
function valueBefore(map: KeyedType, key: string, transaction: Y.Transaction) {
  // A key's current value is its rightmost item; items added by this transaction sit
  // to the right of, or between, the ones that were there before.
  let item = map._map.get(key) ?? null;
  while (item !== null && item.id.clock >= (transaction.beforeState.get(item.id.client) ?? 0)) {
    item = item.left;
  }
  if (item === null || (item.deleted && !Y.isDeleted(transaction.deleteSet, item.id))) {
    return undefined;
  }
  return item.content.getContent().at(-1) as unknown;
}

/**
 * The points and pressure of object `id` before `transaction`, if it was a stroke
 * then. Call from an observer of `objects` during that transaction.
 */
export function strokeInkBefore(
  objects: KeyedType,
  id: string,
  transaction: Y.Transaction,
): StrokeInk | null {
  const map = valueBefore(objects, id, transaction);
  if (!(map instanceof Y.Map) || valueBefore(map, 'type', transaction) !== 'stroke') return null;
  return {
    points: valueBefore(map, 'points', transaction),
    pressure: valueBefore(map, 'pressure', transaction),
  };
}

function sameNumbers(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  return a.every((value, i) => value === b[i]);
}

/** Whether the object map `map` still has exactly the points and pressure in `ink`. */
export function hasSameInk(ink: StrokeInk, map: Y.Map<unknown>): boolean {
  return (
    sameNumbers(ink.points, map.get('points')) && sameNumbers(ink.pressure, map.get('pressure'))
  );
}
