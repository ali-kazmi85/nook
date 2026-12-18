import * as Y from 'yjs';
import {
  MAX_MESSAGE_BYTES,
  MAX_OBJECTS,
  MAX_SNAPSHOT_BYTES,
  MAX_STROKE_POINTS,
  MAX_TEXT_LENGTH,
} from './limits';
import { getObjectsMap, META_KEY, OBJECTS_KEY, parseObjectMap } from './read';
import { hasSameInk, strokeInkBefore, type StrokeInk } from './strokeInk';

export type DocUpdateError =
  | 'too-large'
  | 'malformed'
  | 'missing-deps'
  | 'unknown-root'
  | 'invalid-object'
  | 'text-too-long'
  | 'too-many-points'
  | 'invalid-meta'
  | 'too-many-objects'
  | 'board-too-large';

export type ValidateDocUpdateResult = { ok: true } | { ok: false; reason: DocUpdateError };

const ROOT_KEYS: ReadonlySet<string> = new Set([OBJECTS_KEY, META_KEY]);

function isMetaValue(value: unknown): boolean {
  if (typeof value === 'string') return value.length <= MAX_TEXT_LENGTH;
  if (typeof value === 'number') return Number.isFinite(value);
  return typeof value === 'boolean';
}

/**
 * Why an object failed the schema, when the cause is one of the ADR-007 limits:
 * more than 10,000 characters of text, or more than 2,000 points (or pressure
 * values). Anything else is `invalid-object`.
 */
function objectError(map: unknown): DocUpdateError {
  if (!(map instanceof Y.Map)) return 'invalid-object';
  const text: unknown = map.get('text');
  if (text instanceof Y.Text && text.length > MAX_TEXT_LENGTH) return 'text-too-long';
  const points: unknown = map.get('points');
  const pressure: unknown = map.get('pressure');
  if (
    (Array.isArray(points) && points.length > MAX_STROKE_POINTS * 2) ||
    (Array.isArray(pressure) && pressure.length > MAX_STROKE_POINTS)
  ) {
    return 'too-many-points';
  }
  return 'invalid-object';
}

export interface ApplyValidatedUpdateOptions {
  /** Upper bound on the encoded size of `doc` before the update, for the board size check. */
  stateBytes: number;
  /** Transaction origin passed to `Y.applyUpdate`. */
  origin?: unknown;
}

/**
 * Applies an inbound Yjs update to `doc` and checks the result (ADR-007): message
 * size, root types, the shape of every object the update touches, object count and
 * board size. It also refuses, as `invalid-object`, any change to the points or
 * pressure of a stroke that was in `doc` before the update (ADR-002), however the
 * update makes it: a set of the prop, or the stroke's map replaced under its id.
 * The gateway calls this on its cached live doc per board, so it never rebuilds the
 * board for each message.
 *
 * **If the result is not ok, `doc` may already contain the rejected update and must
 * be discarded.** An update that depends on state `doc` doesn't have is rejected as
 * `missing-deps`; the client re-syncs and sends it again with its dependencies.
 */
export function applyValidatedUpdate(
  doc: Y.Doc,
  update: Uint8Array,
  { stateBytes, origin = null }: ApplyValidatedUpdateOptions,
): ValidateDocUpdateResult {
  if (update.byteLength > MAX_MESSAGE_BYTES) return { ok: false, reason: 'too-large' };

  const objects = getObjectsMap(doc);
  const meta = doc.getMap<unknown>(META_KEY);
  const countBefore = objects.size;
  const touched = new Set<string>();
  // Only the strokes this update touches are read, never the whole board.
  const strokesBefore = new Map<string, StrokeInk>();
  const observer = (events: Y.YEvent<Y.AbstractType<unknown>>[], transaction: Y.Transaction) => {
    for (const event of events) {
      if (event.target === objects) event.changes.keys.forEach((_, id) => touched.add(id));
      else touched.add(String(event.path[0]));
    }
    for (const id of touched) {
      const ink = strokeInkBefore(objects, id, transaction);
      if (ink !== null) strokesBefore.set(id, ink);
    }
  };
  objects.observeDeep(observer);
  try {
    Y.applyUpdate(doc, update, origin);
  } catch {
    return { ok: false, reason: 'malformed' };
  } finally {
    objects.unobserveDeep(observer);
  }
  if (doc.store.pendingStructs !== null || doc.store.pendingDs !== null) {
    return { ok: false, reason: 'missing-deps' };
  }

  if ([...doc.share.keys()].some((key) => !ROOT_KEYS.has(key))) {
    return { ok: false, reason: 'unknown-root' };
  }
  if (objects._start !== null || meta._start !== null) return { ok: false, reason: 'malformed' };
  if (objects.size > MAX_OBJECTS && objects.size > countBefore) {
    return { ok: false, reason: 'too-many-objects' };
  }
  for (const id of touched) {
    const map = objects.get(id);
    if (map !== undefined && !parseObjectMap(id, map)) {
      return { ok: false, reason: objectError(map) };
    }
  }
  for (const [id, ink] of strokesBefore) {
    const map = objects.get(id);
    if (map !== undefined && !hasSameInk(ink, map)) return { ok: false, reason: 'invalid-object' };
  }
  if (![...meta.values()].every(isMetaValue)) return { ok: false, reason: 'invalid-meta' };

  if (
    stateBytes + update.byteLength > MAX_SNAPSHOT_BYTES &&
    Y.encodeStateAsUpdate(doc).byteLength > MAX_SNAPSHOT_BYTES
  ) {
    return { ok: false, reason: 'board-too-large' };
  }
  return { ok: true };
}

/**
 * Checks an inbound Yjs update against `currentState` (the board's state before the
 * update) without keeping anything: see {@link applyValidatedUpdate}.
 */
export function validateDocUpdate(
  update: Uint8Array,
  currentState?: Uint8Array,
): ValidateDocUpdateResult {
  if (update.byteLength > MAX_MESSAGE_BYTES) return { ok: false, reason: 'too-large' };
  const doc = new Y.Doc();
  try {
    if (currentState) Y.applyUpdate(doc, currentState);
    return applyValidatedUpdate(doc, update, { stateBytes: currentState?.byteLength ?? 0 });
  } finally {
    doc.destroy();
  }
}
