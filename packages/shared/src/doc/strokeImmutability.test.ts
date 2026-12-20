import { generateNKeysBetween } from 'fractional-indexing';
import { describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { MAX_OBJECTS, MAX_STROKE_POINTS } from './limits';
import { createObject, deleteObjects, updateObject } from './objects';
import { getObjectsMap, getObjectText, LOCAL_ORIGIN, type ObjectMap } from './read';
import type { NewBoardObject } from './schema';
import { hasSameInk, strokeInkBefore } from './strokeInk';
import { exchange, newObjects } from './testFixtures';
import { applyValidatedUpdate, validateDocUpdate } from './validateUpdate';

// Call-through spies, so the cost tests can count stroke reads and comparisons.
vi.mock('./strokeInk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./strokeInk')>();
  return {
    ...actual,
    strokeInkBefore: vi.fn(actual.strokeInkBefore),
    hasSameInk: vi.fn(actual.hasSameInk),
  };
});

/**
 * Stroke points and pressure are immutable once the stroke is in the doc (ADR-002,
 * amended by #15), and the server enforces it however an update is made (#39).
 */

const refused = { ok: false, reason: 'invalid-object' };
const accepted = { ok: true };

const penStroke = {
  ...newObjects.stroke,
  pressure: [0.2, 0.5, 0.9],
} satisfies NewBoardObject;

/** A board holding one stroke made by the helpers, plus a sticky note. */
function board(stroke: NewBoardObject = newObjects.stroke) {
  const doc = new Y.Doc();
  const id = createObject(doc, stroke);
  const note = createObject(doc, newObjects.sticky);
  return { doc, id, note, state: Y.encodeStateAsUpdate(doc) };
}

/** Runs `change` on a copy of `base` (as another client) and returns its update. */
function updateFrom(base: Y.Doc, change: (doc: Y.Doc) => void): Uint8Array {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(base));
  const before = Y.encodeStateVector(doc);
  change(doc);
  return Y.encodeStateAsUpdate(doc, before);
}

/** The stroke's Y.Map in `doc`, written to directly like a client skipping the helpers. */
function strokeMap(doc: Y.Doc, id: string): ObjectMap {
  const map = getObjectsMap(doc).get(id);
  if (!map) throw new Error(`no object ${id}`);
  return map;
}

function mapOf(props: Record<string, unknown>): ObjectMap {
  const map: ObjectMap = new Y.Map();
  for (const [key, value] of Object.entries(props)) map.set(key, value);
  return map;
}

/** A copy of the stroke's map with some props replaced. */
function copyWith(doc: Y.Doc, id: string, props: Record<string, unknown>): ObjectMap {
  return mapOf({ ...strokeMap(doc, id).toJSON(), ...props });
}

describe('stroke points are immutable on the server (#39)', () => {
  const points = newObjects.stroke.points;

  it.each([
    ['replacing the points', [9, 9, 8, 8, 7, 7]],
    ['appending a point', [...points, 7, 7]],
    ['deleting a point', points.slice(0, -2)],
    ['changing one value', points.map((value, i) => (i === 3 ? value + 1 : value))],
    ['reordering the points', [3, 5, 1, 2, 0, 0]],
  ])('refuses %s', (_, next) => {
    const { doc, id, state } = board();
    const update = updateFrom(doc, (d) => strokeMap(d, id).set('points', next));
    expect(validateDocUpdate(update, state)).toEqual(refused);
  });

  it.each([
    ['changing one pressure value', (m: ObjectMap) => m.set('pressure', [0.2, 0.5, 0.8])],
    ['replacing the pressure', (m: ObjectMap) => m.set('pressure', [1, 1, 1])],
    ['removing the pressure', (m: ObjectMap) => m.delete('pressure')],
  ])('refuses %s', (_, change) => {
    const { doc, id, state } = board(penStroke);
    expect(
      validateDocUpdate(
        updateFrom(doc, (d) => change(strokeMap(d, id))),
        state,
      ),
    ).toEqual(refused);
  });

  it('refuses adding pressure to a stroke drawn without it', () => {
    const { doc, id, state } = board();
    const update = updateFrom(doc, (d) => strokeMap(d, id).set('pressure', [0.5, 0.5, 0.5]));
    expect(validateDocUpdate(update, state)).toEqual(refused);
  });

  it('refuses replacing the whole stroke map under the same id with other points', () => {
    const { doc, id, state } = board(penStroke);
    const newPoints = updateFrom(doc, (d) =>
      getObjectsMap(d).set(id, copyWith(d, id, { points: [0, 0, 4, 4, 8, 8] })),
    );
    const newPressure = updateFrom(doc, (d) =>
      getObjectsMap(d).set(id, copyWith(d, id, { pressure: [1, 1, 1] })),
    );
    expect(validateDocUpdate(newPoints, state)).toEqual(refused);
    expect(validateDocUpdate(newPressure, state)).toEqual(refused);
  });

  it('refuses a delete and re-create of the same id with other points in one update', () => {
    const { doc, id, state } = board();
    const update = updateFrom(doc, (d) =>
      d.transact(() => {
        const copy = copyWith(d, id, { points: [0, 0, 4, 4] });
        getObjectsMap(d).delete(id);
        getObjectsMap(d).set(id, copy);
      }),
    );
    expect(validateDocUpdate(update, state)).toEqual(refused);
  });

  it('compares with the points from before the update, not ones it set on the old map', () => {
    const { doc, id, state } = board();
    const forged = [0, 0, 4, 4];
    const update = updateFrom(doc, (d) =>
      d.transact(() => {
        strokeMap(d, id).set('points', forged);
        getObjectsMap(d).set(id, copyWith(d, id, { points: forged }));
      }),
    );
    expect(validateDocUpdate(update, state)).toEqual(refused);
  });

  it('refuses a merged update with an allowed change and a points change as a whole', () => {
    const { doc, id, note, state } = board();
    const update = Y.mergeUpdates([
      updateFrom(doc, (d) => updateObject(d, note, { x: 400 })),
      updateFrom(doc, (d) => strokeMap(d, id).set('points', [0, 0, 1, 1])),
    ]);
    expect(validateDocUpdate(update, state)).toEqual(refused);
  });

  it('refuses on the gateway live doc too (applyValidatedUpdate)', () => {
    const { doc, id, state } = board();
    const live = new Y.Doc();
    Y.applyUpdate(live, state);
    const update = updateFrom(doc, (d) => strokeMap(d, id).set('points', [0, 0, 1, 1]));
    expect(applyValidatedUpdate(live, update, { stateBytes: state.byteLength })).toEqual(refused);
  });
});

describe('everything else about strokes is still allowed (#39)', () => {
  it(`accepts creating a stroke at the ${MAX_STROKE_POINTS}-point limit, with pressure`, () => {
    const stroke = {
      ...newObjects.stroke,
      points: Array.from({ length: MAX_STROKE_POINTS * 2 }, (_, i) => i),
      pressure: new Array<number>(MAX_STROKE_POINTS).fill(0.5),
    };
    expect(validateDocUpdate(updateFrom(new Y.Doc(), (d) => createObject(d, stroke)))).toEqual(
      accepted,
    );
  });

  it.each([
    ['a move', { x: 300, y: -40 }],
    ['a rotation', { rotation: 45 }],
    ['a color change', { color: 'sage' }],
    ['a width change', { width: 8 }],
  ] as const)('accepts %s', (_, patch) => {
    const { doc, id, state } = board(penStroke);
    expect(
      validateDocUpdate(
        updateFrom(doc, (d) => updateObject(d, id, patch)),
        state,
      ),
    ).toEqual(accepted);
  });

  it('accepts deleting a stroke', () => {
    const { doc, id, state } = board(penStroke);
    expect(
      validateDocUpdate(
        updateFrom(doc, (d) => deleteObjects(d, [id])),
        state,
      ),
    ).toEqual(accepted);
  });

  it('accepts undo and redo of a move and of a delete, each sent as it happens', () => {
    const live = new Y.Doc();
    const client = new Y.Doc();
    const send = (update: Uint8Array) =>
      applyValidatedUpdate(live, update, {
        stateBytes: Y.encodeStateAsUpdate(live).byteLength,
      });
    const results: unknown[] = [];
    client.on('update', (update: Uint8Array) => results.push(send(update)));
    const id = createObject(client, penStroke, LOCAL_ORIGIN);
    const undo = new Y.UndoManager(getObjectsMap(client), {
      trackedOrigins: new Set([LOCAL_ORIGIN]),
      captureTimeout: 0,
    });

    updateObject(client, id, { x: 99 }, LOCAL_ORIGIN);
    undo.undo();
    undo.redo();
    deleteObjects(client, [id], LOCAL_ORIGIN);
    expect(getObjectsMap(live).has(id)).toBe(false);
    undo.undo();
    expect(strokeMap(live, id).get('points')).toEqual(penStroke.points);
    expect(strokeMap(live, id).get('pressure')).toEqual(penStroke.pressure);
    undo.redo();
    undo.undo();

    expect(results.length).toBeGreaterThanOrEqual(7);
    for (const result of results) expect(result).toEqual(accepted);
    expect(strokeMap(live, id).get('x')).toBe(99);
  });

  it('accepts a delete and its undo made offline, sent as one update on reconnect', () => {
    const { doc, id, state } = board(penStroke);
    const update = updateFrom(doc, (d) => {
      const undo = new Y.UndoManager(getObjectsMap(d), { trackedOrigins: new Set([LOCAL_ORIGIN]) });
      deleteObjects(d, [id], LOCAL_ORIGIN);
      undo.stopCapturing();
      undo.undo();
    });
    expect(validateDocUpdate(update, state)).toEqual(accepted);
  });

  it.each([true, false])(
    'accepts a new stroke under the id of one deleted by an earlier update (gc: %s)',
    (gc) => {
      const { id, state } = board();
      const live = new Y.Doc({ gc });
      Y.applyUpdate(live, state);
      const send = (update: Uint8Array) =>
        applyValidatedUpdate(live, update, { stateBytes: Y.encodeStateAsUpdate(live).byteLength });
      const client = new Y.Doc();
      Y.applyUpdate(client, state);
      const deleted = updateFrom(client, (d) => deleteObjects(d, [id]));
      Y.applyUpdate(client, deleted);
      const recreated = updateFrom(client, (d) =>
        getObjectsMap(d).set(id, mapOf({ ...newObjects.stroke, z: 'a0', points: [0, 0, 6, 6] })),
      );
      expect(send(deleted)).toEqual(accepted);
      expect(send(recreated)).toEqual(accepted);
    },
  );

  it('accepts offline edits from two clients merged on reconnect', () => {
    const { doc, id, state } = board(penStroke);
    const [a, b] = [new Y.Doc(), new Y.Doc()];
    Y.applyUpdate(a, state);
    Y.applyUpdate(b, state);
    const sv = Y.encodeStateVector(doc);
    updateObject(a, id, { x: 1, rotation: 10 });
    createObject(a, newObjects.stroke);
    updateObject(b, id, { color: 'blue' });
    deleteObjects(b, [id]);
    exchange(a, b);
    expect(validateDocUpdate(Y.encodeStateAsUpdate(a, sv), state)).toEqual(accepted);
  });

  it('accepts edits to other objects next to an untouched stroke', () => {
    const { doc, note, state } = board(penStroke);
    const update = updateFrom(doc, (d) => {
      getObjectText(d, note)?.insert(0, 'hi ');
      updateObject(d, note, { color: 'sage' });
      createObject(d, newObjects.rect);
    });
    expect(validateDocUpdate(update, state)).toEqual(accepted);
  });

  it('still lets line and arrow points change', () => {
    const doc = new Y.Doc();
    const line = createObject(doc, newObjects.line);
    const arrow = createObject(doc, newObjects.arrow);
    const update = updateFrom(doc, (d) => {
      updateObject(d, line, { points: [0, 0, 5, 5] });
      strokeMap(d, arrow).set('points', [0, 0, 9, 9]);
    });
    expect(validateDocUpdate(update, Y.encodeStateAsUpdate(doc))).toEqual(accepted);
  });
});

/** Adds `count` strokes of `pointCount` points each as raw maps, in one transaction. */
function addStrokes(doc: Y.Doc, count: number, pointCount: number): string[] {
  const keys = generateNKeysBetween(null, null, count);
  const ids = keys.map((_, i) => `s${i}`);
  const strokePoints = Array.from({ length: pointCount * 2 }, (_, i) => i);
  doc.transact(() => {
    ids.forEach((id, i) => {
      getObjectsMap(doc).set(id, mapOf({ ...newObjects.stroke, z: keys[i], points: strokePoints }));
    });
  });
  return ids;
}

/**
 * The check runs on every inbound update, so it must cost what the update touches,
 * not what the board holds. `Y.Map#get` calls count reads of object props.
 */
// Each measure copies the whole board of thousands of strokes into a fresh doc before
// the timed part: under a second alone, past Vitest's 5 s default when other test runs
// share the CPU (#205). The validation itself is still held to its own bound below.
describe('cost on a board of thousands of strokes (#39)', { timeout: 30_000 }, () => {
  const BOARD_STROKES = MAX_OBJECTS - 10;
  const live = new Y.Doc();
  const ids = addStrokes(live, BOARD_STROKES, 20);
  const big = 'big';
  getObjectsMap(live).set(
    big,
    mapOf({
      ...newObjects.stroke,
      z: 'a0',
      points: Array.from({ length: MAX_STROKE_POINTS * 2 }, (_, i) => i),
      pressure: new Array<number>(MAX_STROKE_POINTS).fill(0.5),
    }),
  );
  const note = createObject(live, newObjects.sticky);

  /**
   * Applies `change` from another client. Returns the result, the time, `Y.Map#get`
   * calls, how many strokes had their before-values rebuilt, and how many were compared.
   */
  function measure(change: (doc: Y.Doc) => void) {
    const update = updateFrom(live, change);
    const doc = new Y.Doc();
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(live));
    const before = vi.mocked(strokeInkBefore);
    const compare = vi.mocked(hasSameInk);
    before.mockClear();
    compare.mockClear();
    const get = vi.spyOn(Y.Map.prototype, 'get');
    try {
      const start = performance.now();
      const result = applyValidatedUpdate(doc, update, { stateBytes: 0 });
      const ms = performance.now() - start;
      const rebuilt = before.mock.results.filter((r) => r.value !== null).length;
      return {
        result,
        ms,
        reads: get.mock.calls.length,
        rebuilt,
        compared: compare.mock.calls.length,
      };
    } finally {
      get.mockRestore();
    }
  }

  it('0 touched strokes: rebuilds and compares no stroke', () => {
    const { result, reads, rebuilt, compared, ms } = measure((d) =>
      updateObject(d, note, { x: 1 }),
    );
    expect(result).toEqual(accepted);
    expect({ rebuilt, compared }).toEqual({ rebuilt: 0, compared: 0 });
    expect(reads).toBeLessThan(20);
    expect(ms).toBeLessThan(1_000);
  });

  it('1 touched stroke: rebuilds and compares that one only', () => {
    const { result, reads, rebuilt, compared, ms } = measure((d) =>
      updateObject(d, ids[7] ?? '', { x: 1 }),
    );
    expect(result).toEqual(accepted);
    expect({ rebuilt, compared }).toEqual({ rebuilt: 1, compared: 1 });
    expect(reads).toBeLessThan(20);
    expect(ms).toBeLessThan(1_000);
  });

  it('many touched strokes: work grows with the update, not the board', () => {
    const moved = ids.slice(0, 500);
    const { result, reads, rebuilt, compared, ms } = measure((d) =>
      d.transact(() => moved.forEach((id) => strokeMap(d, id).set('x', 2))),
    );
    expect(result).toEqual(accepted);
    expect({ rebuilt, compared }).toEqual({ rebuilt: moved.length, compared: moved.length });
    expect(reads).toBeLessThan(moved.length * 8);
    expect(ms).toBeLessThan(1_000);
  });

  it(`a stroke at the ${MAX_STROKE_POINTS}-point limit: a move passes, one changed value does not`, () => {
    const move = measure((d) => updateObject(d, big, { rotation: 3 }));
    const last = MAX_STROKE_POINTS * 2 - 1;
    const forged = Array.from({ length: MAX_STROKE_POINTS * 2 }, (_, i) => (i === last ? 0 : i));
    const forge = measure((d) => strokeMap(d, big).set('points', forged));
    expect(move.result).toEqual(accepted);
    expect(forge.result).toEqual(refused);
    expect(move.ms).toBeLessThan(1_000);
    expect(forge.ms).toBeLessThan(1_000);
  });
});
