import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { createObject, updateObject } from './objects';
import { getObject, getObjectText, LOCAL_ORIGIN } from './read';
import { setShapeKind } from './shapeKind';
import { exchange, newObjects } from './testFixtures';

function recordOrigins(doc: Y.Doc): unknown[] {
  const origins: unknown[] = [];
  doc.on('afterTransaction', (transaction) => origins.push(transaction.origin));
  return origins;
}

describe('setShapeKind', () => {
  it('turns rectangles into ellipses and back, keeping id, geometry, label and style', () => {
    const doc = new Y.Doc();
    const id = createObject(doc, { ...newObjects.rect, dashed: true });
    const before = getObject(doc, id);
    expect(setShapeKind(doc, [id], 'ellipse')).toBe(1);
    expect(getObject(doc, id)).toEqual({ ...before, type: 'ellipse' });
    expect(getObjectText(doc, id)?.toString()).toBe('Landing');
    expect(setShapeKind(doc, [id], 'rect')).toBe(1);
    expect(getObject(doc, id)).toEqual(before);
  });

  it('changes several in one LOCAL_ORIGIN transaction and skips other types', () => {
    const doc = new Y.Doc();
    const rect = createObject(doc, newObjects.rect);
    const ellipse = createObject(doc, newObjects.ellipse);
    const arrow = createObject(doc, newObjects.arrow);
    const origins = recordOrigins(doc);
    expect(setShapeKind(doc, [rect, ellipse, arrow, 'missing'], 'ellipse')).toBe(1);
    expect(origins).toEqual([LOCAL_ORIGIN]);
    expect(getObject(doc, rect)?.type).toBe('ellipse');
    expect(getObject(doc, arrow)?.type).toBe('arrow');
  });

  it('writes nothing when every shape already has the kind', () => {
    const doc = new Y.Doc();
    const id = createObject(doc, newObjects.ellipse);
    const origins = recordOrigins(doc);
    expect(setShapeKind(doc, [id], 'ellipse', 'other')).toBe(0);
    expect(origins).toEqual([]);
  });

  it('keeps a concurrent edit to another prop', () => {
    const a = new Y.Doc();
    const b = new Y.Doc();
    const id = createObject(a, newObjects.rect);
    exchange(a, b);
    setShapeKind(a, [id], 'ellipse');
    updateObject(b, id, { dashed: true });
    exchange(a, b);
    for (const doc of [a, b]) {
      expect(getObject(doc, id)).toMatchObject({ type: 'ellipse', dashed: true });
    }
  });
});
