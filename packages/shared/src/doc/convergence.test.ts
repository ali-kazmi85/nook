import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { createObject, updateObject } from './objects';
import { bringToFront } from './order';
import { getObject, getObjectsMap, getObjectsSorted, getObjectText, LOCAL_ORIGIN } from './read';
import { exchange, newObjects } from './testFixtures';

function peers() {
  return [new Y.Doc(), new Y.Doc()] as const;
}

describe('two-doc convergence', () => {
  it('keeps both objects when two clients create concurrently (AC-03)', () => {
    const [a, b] = peers();
    const fromA = createObject(a, newObjects.sticky);
    const fromB = createObject(b, newObjects.rect);
    exchange(a, b);
    expect(getObjectsSorted(a)).toEqual(getObjectsSorted(b));
    expect(
      getObjectsSorted(a)
        .map((o) => o.id)
        .sort(),
    ).toEqual([fromA, fromB].sort());
  });

  it('keeps concurrent edits to different props of one object', () => {
    const [a, b] = peers();
    const id = createObject(a, newObjects.rect);
    exchange(a, b);
    updateObject(a, id, { x: 500, y: 600 });
    updateObject(b, id, { color: 'clay', dashed: true });
    exchange(a, b);
    for (const doc of [a, b]) {
      expect(getObjectsSorted(doc)).toEqual([
        expect.objectContaining({ id, x: 500, y: 600, color: 'clay', dashed: true }),
      ]);
    }
  });

  it('resolves concurrent edits to the same prop to one value on both clients', () => {
    const [a, b] = peers();
    const id = createObject(a, newObjects.rect);
    exchange(a, b);
    updateObject(a, id, { x: 1 });
    updateObject(b, id, { x: 2 });
    exchange(a, b);
    expect(getObjectsSorted(a)).toEqual(getObjectsSorted(b));
  });

  it('merges concurrent text edits per character', () => {
    const [a, b] = peers();
    const id = createObject(a, { ...newObjects.sticky, text: 'join' });
    exchange(a, b);
    getObjectText(a, id)?.insert(0, 'just ');
    getObjectText(b, id)?.insert(4, ' it');
    exchange(a, b);
    expect(getObjectText(a, id)?.toString()).toBe('just join it');
    expect(getObjectText(b, id)?.toString()).toBe('just join it');
  });

  it('produces no duplicates when the same update is applied twice (AC-07)', () => {
    const [a, b] = peers();
    const updates: Uint8Array[] = [];
    a.on('update', (update: Uint8Array) => updates.push(update));
    createObject(a, newObjects.sticky);
    createObject(a, newObjects.stroke);
    for (const update of [...updates, ...updates]) Y.applyUpdate(b, update);
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
    expect(getObjectsSorted(b)).toHaveLength(2);
    expect(getObjectsSorted(b)).toEqual(getObjectsSorted(a));
  });

  it('orders concurrent bring-to-front on different objects the same way everywhere', () => {
    const [a, b] = peers();
    const back = createObject(a, newObjects.rect);
    const first = createObject(a, newObjects.sticky);
    const top = createObject(a, newObjects.text);
    exchange(a, b);
    bringToFront(a, [back]);
    bringToFront(b, [first]);
    exchange(a, b);

    const order = (doc: Y.Doc) => getObjectsSorted(doc).map((o) => o.id);
    expect(order(a)).toEqual(order(b));
    expect(order(a)[0]).toBe(top);
    expect(order(a).slice(1).sort()).toEqual([back, first].sort());

    const c = new Y.Doc();
    Y.applyUpdate(c, Y.encodeStateAsUpdate(b));
    expect(order(c)).toEqual(order(a));
  });
});

describe('LOCAL_ORIGIN undo scope (ADR-005)', () => {
  it('undoes only local helper changes, never a remote participant’s', () => {
    const [a, b] = peers();
    const undo = new Y.UndoManager(getObjectsMap(a), { trackedOrigins: new Set([LOCAL_ORIGIN]) });
    const mine = createObject(a, newObjects.sticky);
    const theirs = createObject(b, newObjects.rect);
    exchange(a, b);
    undo.undo();
    expect(getObjectsSorted(a).map((o) => o.id)).toEqual([theirs]);
    expect(getObject(a, mine)).toBeNull();
  });
});
