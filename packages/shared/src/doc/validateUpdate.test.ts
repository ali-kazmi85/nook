import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  MAX_MESSAGE_BYTES,
  MAX_OBJECTS,
  MAX_SNAPSHOT_BYTES,
  MAX_STROKE_POINTS,
  MAX_TEXT_LENGTH,
} from './limits';
import { createObject, deleteObjects, updateObject } from './objects';
import { getObjectsMap, getObjectText } from './read';
import { setShapeKind } from './shapeKind';
import { addNotes, docOfClient, lengthsForSize, newObjects } from './testFixtures';
import { applyValidatedUpdate, validateDocUpdate } from './validateUpdate';

/** Runs `change` on a copy of `base` and returns the update it produced. */
function updateFrom(base: Y.Doc, change: (doc: Y.Doc) => void): Uint8Array {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(base));
  const before = Y.encodeStateVector(doc);
  change(doc);
  return Y.encodeStateAsUpdate(doc, before);
}

function boardWith(...types: (keyof typeof newObjects)[]) {
  const doc = new Y.Doc();
  const ids = types.map((type) => createObject(doc, newObjects[type]));
  return { doc, ids, state: Y.encodeStateAsUpdate(doc) };
}

describe('validateDocUpdate', () => {
  it('accepts updates made by the helpers', () => {
    const { doc, ids, state } = boardWith('sticky', 'stroke');
    const [note = ''] = ids;
    const updates = [
      updateFrom(doc, (d) => createObject(d, newObjects.arrow)),
      updateFrom(doc, (d) => updateObject(d, note, { color: 'sage' })),
      updateFrom(doc, (d) => getObjectText(d, note)?.insert(0, 'hi ')),
      updateFrom(doc, (d) => deleteObjects(d, ids)),
      updateFrom(doc, (d) => d.getMap('meta').set('title', 'Design sync')),
    ];
    for (const update of updates) expect(validateDocUpdate(update, state)).toEqual({ ok: true });
    expect(validateDocUpdate(state)).toEqual({ ok: true });
  });

  it('accepts a shape switched between rect and ellipse in place by setShapeKind (#16)', () => {
    const { doc, ids, state } = boardWith('rect');
    const update = updateFrom(doc, (d) => setShapeKind(d, ids, 'ellipse'));
    expect(validateDocUpdate(update, state)).toEqual({ ok: true });
  });

  it('rejects a raw type flip to a type whose props do not fit', () => {
    const { doc, ids, state } = boardWith('rect');
    const [rect = ''] = ids;
    const update = updateFrom(doc, (d) => getObjectsMap(d).get(rect)?.set('type', 'arrow'));
    expect(validateDocUpdate(update, state)).toEqual({ ok: false, reason: 'invalid-object' });
  });

  it('rejects a message over 1 MB', () => {
    expect(validateDocUpdate(new Uint8Array(MAX_MESSAGE_BYTES + 1))).toEqual({
      ok: false,
      reason: 'too-large',
    });
  });

  it('rejects bytes that are not a Yjs update', () => {
    const garbage = new Uint8Array([255, 255, 255, 255, 255, 255, 255, 255, 1]);
    expect(validateDocUpdate(garbage)).toEqual({ ok: false, reason: 'malformed' });
  });

  it('rejects unknown root types', () => {
    const update = updateFrom(new Y.Doc(), (d) => d.getArray('junk').push([1]));
    expect(validateDocUpdate(update)).toEqual({ ok: false, reason: 'unknown-root' });
  });

  it('rejects array content under the objects root', () => {
    const update = updateFrom(new Y.Doc(), (d) => d.getArray('objects').push([1]));
    expect(validateDocUpdate(update)).toEqual({ ok: false, reason: 'malformed' });
  });

  it('rejects an object with an invalid prop', () => {
    const { doc, ids, state } = boardWith('rect');
    const update = updateFrom(doc, (d) =>
      getObjectsMap(d)
        .get(ids[0] ?? '')
        ?.set('w', -5),
    );
    expect(validateDocUpdate(update, state)).toEqual({ ok: false, reason: 'invalid-object' });
  });

  it('rejects a new object that does not match the schema', () => {
    const update = updateFrom(new Y.Doc(), (d) => {
      const map = new Y.Map<unknown>();
      map.set('type', 'image');
      getObjectsMap(d).set('x1', map);
    });
    expect(validateDocUpdate(update)).toEqual({ ok: false, reason: 'invalid-object' });
  });

  it('rejects text pushed past 10,000 characters as text-too-long', () => {
    const { doc, ids, state } = boardWith('sticky');
    const update = updateFrom(doc, (d) =>
      getObjectText(d, ids[0] ?? '')?.insert(0, 'x'.repeat(10_000)),
    );
    expect(validateDocUpdate(update, state)).toEqual({ ok: false, reason: 'text-too-long' });
  });

  it('rejects non-primitive meta values', () => {
    const update = updateFrom(new Y.Doc(), (d) => d.getMap('meta').set('title', { nested: true }));
    expect(validateDocUpdate(update)).toEqual({ ok: false, reason: 'invalid-meta' });
  });

  it(`rejects an update that takes the board past ${MAX_OBJECTS} objects`, () => {
    const doc = new Y.Doc();
    const objects = getObjectsMap(doc);
    doc.transact(() => {
      for (let i = 0; i < MAX_OBJECTS - 1; i++) objects.set(`o${i}`, new Y.Map());
    });
    const state = Y.encodeStateAsUpdate(doc);
    const one = updateFrom(doc, (d) => createObject(d, newObjects.rect));
    const two = updateFrom(doc, (d) => {
      createObject(d, newObjects.rect);
      getObjectsMap(d).set('extra', new Y.Map());
    });
    expect(validateDocUpdate(one, state)).toEqual({ ok: true });
    expect(validateDocUpdate(two, state)).toEqual({ ok: false, reason: 'too-many-objects' });
  });

  it('rejects an update whose dependencies are missing, valid or not', () => {
    /** The next update from a client whose earlier update the server never saw. */
    function afterUnseen(change: (doc: Y.Doc) => void): Uint8Array {
      const doc = new Y.Doc();
      createObject(doc, newObjects.rect);
      const before = Y.encodeStateVector(doc);
      change(doc);
      return Y.encodeStateAsUpdate(doc, before);
    }
    const valid = afterUnseen((d) => createObject(d, newObjects.sticky));
    const evil = afterUnseen((d) => {
      const map = new Y.Map<unknown>();
      map.set('type', 'evil');
      getObjectsMap(d).set('bad', map);
    });
    for (const update of [valid, evil]) {
      expect(validateDocUpdate(update)).toEqual({ ok: false, reason: 'missing-deps' });
    }
  });

  it('rejects a delete of content the server does not have', () => {
    const { doc, ids } = boardWith('rect');
    const update = updateFrom(doc, (d) => deleteObjects(d, ids));
    expect(validateDocUpdate(update)).toEqual({ ok: false, reason: 'missing-deps' });
  });

  it('rejects an embed hidden in note text', () => {
    const { doc, ids, state } = boardWith('sticky');
    const update = updateFrom(doc, (d) =>
      getObjectText(d, ids[0] ?? '')?.insertEmbed(0, { blob: 'x'.repeat(20_000) }),
    );
    expect(validateDocUpdate(update, state)).toEqual({ ok: false, reason: 'invalid-object' });
  });
});

describe('applyValidatedUpdate', () => {
  it('validates successive updates against one live doc and keeps them applied', () => {
    const client = new Y.Doc();
    const live = new Y.Doc();
    const updates: Uint8Array[] = [];
    client.on('update', (update: Uint8Array) => updates.push(update));
    const id = createObject(client, newObjects.sticky);
    updateObject(client, id, { color: 'sage' });
    getObjectText(client, id)?.insert(0, 'hello');

    for (const update of updates) {
      expect(applyValidatedUpdate(live, update, { stateBytes: 0 })).toEqual({ ok: true });
    }
    expect(getObjectsMap(live).get(id)?.get('color')).toBe('sage');
    expect(getObjectText(live, id)?.toString()).toBe(getObjectText(client, id)?.toString());
  });

  it('passes the origin to the transaction', () => {
    const live = new Y.Doc();
    const origins: unknown[] = [];
    live.on('update', (_update: Uint8Array, origin: unknown) => origins.push(origin));
    const update = updateFrom(new Y.Doc(), (d) => createObject(d, newObjects.rect));

    applyValidatedUpdate(live, update, { stateBytes: 0, origin: 'socket-1' });

    expect(origins).toEqual(['socket-1']);
  });

  it('reports missing dependencies on the live doc', () => {
    const client = new Y.Doc();
    createObject(client, newObjects.rect);
    const before = Y.encodeStateVector(client);
    createObject(client, newObjects.sticky);
    const next = Y.encodeStateAsUpdate(client, before);

    expect(applyValidatedUpdate(new Y.Doc(), next, { stateBytes: 0 })).toEqual({
      ok: false,
      reason: 'missing-deps',
    });
  });

  it('measures the board only when the size bound passes the snapshot limit', () => {
    const update = updateFrom(new Y.Doc(), (d) => createObject(d, newObjects.rect));

    expect(applyValidatedUpdate(new Y.Doc(), update, { stateBytes: MAX_SNAPSHOT_BYTES })).toEqual({
      ok: true,
    });
  });
});

/** A raw stroke map with `count` points (and pressure, when asked), bypassing the helpers. */
function rawStroke(count: number, withPressure = false): Y.Map<unknown> {
  const map = new Y.Map<unknown>();
  const stroke = { ...newObjects.stroke, z: 'a0', points: new Array<number>(count * 2).fill(1) };
  for (const [key, value] of Object.entries(stroke)) map.set(key, value);
  if (withPressure) map.set('pressure', new Array<number>(count).fill(0.5));
  return map;
}

/** Sends `change` from its own client to `live`, as the gateway receives it. */
function send(live: Y.Doc, change: (doc: Y.Doc) => void) {
  const update = updateFrom(live, change);
  return applyValidatedUpdate(live, update, {
    stateBytes: Y.encodeStateAsUpdate(live).byteLength,
  });
}

/** ADR-007 limits (#24): exactly the limit passes, one over is refused with its reason. */
describe('limits at the boundary', () => {
  it(`text: ${MAX_TEXT_LENGTH} characters pass, one more is text-too-long`, () => {
    const { doc, ids, state } = boardWith('sticky');
    const fill = (extra: number) =>
      updateFrom(doc, (d) => {
        const text = getObjectText(d, ids[0] ?? '');
        text?.insert(0, 'x'.repeat(MAX_TEXT_LENGTH - (text.length ?? 0) + extra));
      });
    expect(validateDocUpdate(fill(0), state)).toEqual({ ok: true });
    expect(validateDocUpdate(fill(1), state)).toEqual({ ok: false, reason: 'text-too-long' });
  });

  it('text: many small valid inserts are refused at the one that crosses the limit', () => {
    const live = new Y.Doc();
    const [id = ''] = addNotes(live, [0]);
    const step = 1_000;
    for (let i = 0; i < MAX_TEXT_LENGTH / step; i++) {
      expect(send(live, (d) => getObjectText(d, id)?.insert(0, 'y'.repeat(step)))).toEqual({
        ok: true,
      });
    }
    expect(getObjectText(live, id)?.length).toBe(MAX_TEXT_LENGTH);
    expect(send(live, (d) => getObjectText(d, id)?.insert(0, 'y'))).toEqual({
      ok: false,
      reason: 'text-too-long',
    });
  });

  it(`stroke points: ${MAX_STROKE_POINTS} pass, one more is too-many-points`, () => {
    const add = (map: Y.Map<unknown>) =>
      updateFrom(new Y.Doc(), (d) => getObjectsMap(d).set('s1', map));
    expect(validateDocUpdate(add(rawStroke(MAX_STROKE_POINTS, true)))).toEqual({ ok: true });
    expect(validateDocUpdate(add(rawStroke(MAX_STROKE_POINTS + 1)))).toEqual({
      ok: false,
      reason: 'too-many-points',
    });
    expect(validateDocUpdate(add(rawStroke(MAX_STROKE_POINTS + 1, true)))).toEqual({
      ok: false,
      reason: 'too-many-points',
    });
  });

  it('stroke points: replacing the points of a valid stroke with too many is refused', () => {
    const live = new Y.Doc();
    expect(send(live, (d) => getObjectsMap(d).set('s1', rawStroke(10)))).toEqual({ ok: true });
    const points = new Array<number>((MAX_STROKE_POINTS + 1) * 2).fill(2);
    expect(send(live, (d) => getObjectsMap(d).get('s1')?.set('points', points))).toEqual({
      ok: false,
      reason: 'too-many-points',
    });
  });

  it(`objects: many single-object updates fill the board to ${MAX_OBJECTS}, the next is refused`, () => {
    const live = new Y.Doc();
    addNotes(live, new Array<number>(MAX_OBJECTS - 2).fill(1));
    // Three participants each add one note from the same state, so each one's own
    // check passes; the board takes the first two and refuses the third.
    const [a, b, c] = [1, 2, 3].map(() =>
      updateFrom(live, (d) => createObject(d, newObjects.rect)),
    );
    const apply = (update: Uint8Array | undefined) =>
      applyValidatedUpdate(live, update ?? new Uint8Array(), {
        stateBytes: Y.encodeStateAsUpdate(live).byteLength,
      });
    expect(apply(a)).toEqual({ ok: true });
    expect(apply(b)).toEqual({ ok: true });
    expect(getObjectsMap(live).size).toBe(MAX_OBJECTS);
    expect(apply(c)).toEqual({ ok: false, reason: 'too-many-objects' });
  });

  it(`message: an update of exactly ${MAX_MESSAGE_BYTES} bytes passes, one more byte is too-large`, () => {
    const notesUpdate = (lengths: number[]) => {
      const doc = docOfClient(1);
      addNotes(doc, lengths);
      return Y.encodeStateAsUpdate(doc);
    };
    const lengths = lengthsForSize(MAX_MESSAGE_BYTES, (l) => notesUpdate(l).byteLength);
    const atLimit = notesUpdate(lengths);
    const over = notesUpdate([...lengths.slice(0, -1), (lengths.at(-1) ?? 0) + 1]);
    expect(atLimit.byteLength).toBe(MAX_MESSAGE_BYTES);
    expect(over.byteLength).toBe(MAX_MESSAGE_BYTES + 1);
    expect(validateDocUpdate(atLimit)).toEqual({ ok: true });
    expect(validateDocUpdate(over)).toEqual({ ok: false, reason: 'too-large' });
  });

  it(
    'snapshot: a board of exactly 20 MB passes, one more byte is board-too-large, ' +
      'and so is growth through small updates',
    () => {
      /** The board's notes but the last, as one client's state; the last as another's update. */
      const build = (lengths: number[]) => {
        const doc = docOfClient(1);
        addNotes(doc, lengths.slice(0, -1));
        const state = Y.encodeStateAsUpdate(doc);
        const client = docOfClient(2);
        Y.applyUpdate(client, state);
        addNotes(client, lengths.slice(-1));
        return { state, update: Y.encodeStateAsUpdate(client, Y.encodeStateVector(doc)) };
      };
      const boardBytes = ({ state, update }: { state: Uint8Array; update: Uint8Array }) => {
        const doc = new Y.Doc();
        Y.applyUpdate(doc, state);
        Y.applyUpdate(doc, update);
        return Y.encodeStateAsUpdate(doc).byteLength;
      };
      const lengths = lengthsForSize(MAX_SNAPSHOT_BYTES, (l) => boardBytes(build(l)));
      const last = lengths.at(-1) ?? 0;
      const atLimit = build(lengths);
      const over = build([...lengths.slice(0, -1), last + 1]);
      expect(boardBytes(atLimit)).toBe(MAX_SNAPSHOT_BYTES);
      expect(boardBytes(over)).toBe(MAX_SNAPSHOT_BYTES + 1);

      expect(validateDocUpdate(atLimit.update, atLimit.state)).toEqual({ ok: true });
      expect(validateDocUpdate(over.update, over.state)).toEqual({
        ok: false,
        reason: 'board-too-large',
      });

      // The same board grown by small notes instead: each passes until one would cross.
      const live = new Y.Doc();
      Y.applyUpdate(live, atLimit.state);
      const grow = () => send(live, (d) => addNotes(d, [100]));
      let accepted = 0;
      let result = grow();
      while (result.ok) {
        accepted += 1;
        result = grow();
      }
      expect(accepted).toBeGreaterThan(0);
      expect(result).toEqual({ ok: false, reason: 'board-too-large' });
    },
    60_000,
  );
});
