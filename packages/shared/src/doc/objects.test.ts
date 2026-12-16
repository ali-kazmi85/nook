import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { MAX_OBJECTS } from './limits';
import {
  BoardDocError,
  createObject,
  deleteObjects,
  duplicateObjects,
  DUPLICATE_OFFSET,
  updateObject,
  updateObjects,
} from './objects';
import { getObject, getObjectsMap, getObjectsSorted, getObjectText, LOCAL_ORIGIN } from './read';
import { OBJECT_TYPES, TEXT_OBJECT_TYPES, type ObjectPatch } from './schema';
import { newObjects } from './testFixtures';

function recordOrigins(doc: Y.Doc): unknown[] {
  const origins: unknown[] = [];
  doc.on('afterTransaction', (transaction) => origins.push(transaction.origin));
  return origins;
}

describe('createObject', () => {
  it.each(OBJECT_TYPES)('stores a %s that reads back unchanged', (type) => {
    const doc = new Y.Doc();
    const id = createObject(doc, newObjects[type]);
    expect(getObject(doc, id)).toEqual({ ...newObjects[type], id, z: expect.any(String) });
  });

  it('stores text as a Y.Text so edits merge per character', () => {
    const doc = new Y.Doc();
    const id = createObject(doc, newObjects.sticky);
    const text = getObjectText(doc, id);
    expect(text).toBeInstanceOf(Y.Text);
    text?.insert(0, '> ');
    expect(getObject(doc, id)).toMatchObject({ text: '> Skip the sign-up.' });
  });

  it('only gives text-bearing types a Y.Text', () => {
    const doc = new Y.Doc();
    for (const type of OBJECT_TYPES) {
      const id = createObject(doc, newObjects[type]);
      expect(getObjectText(doc, id) !== null).toBe(TEXT_OBJECT_TYPES.has(type));
    }
  });

  it('puts each new object on top', () => {
    const doc = new Y.Doc();
    const ids = OBJECT_TYPES.map((type) => createObject(doc, newObjects[type]));
    expect(getObjectsSorted(doc).map((o) => o.id)).toEqual(ids);
  });

  it('runs in one transaction with LOCAL_ORIGIN by default, or the given origin', () => {
    const doc = new Y.Doc();
    const origins = recordOrigins(doc);
    createObject(doc, newObjects.rect);
    createObject(doc, newObjects.rect, 'server');
    expect(origins).toEqual([LOCAL_ORIGIN, 'server']);
  });

  it('rejects an invalid object without touching the doc', () => {
    const doc = new Y.Doc();
    const bad = { ...newObjects.rect, w: -1 };
    expect(() => createObject(doc, bad)).toThrow(BoardDocError);
    expect(getObjectsMap(doc).size).toBe(0);
  });

  it(`refuses to go past ${MAX_OBJECTS} objects (ADR-007)`, () => {
    const doc = new Y.Doc();
    const objects = getObjectsMap(doc);
    doc.transact(() => {
      for (let i = 0; i < MAX_OBJECTS - 1; i++) objects.set(`o${i}`, new Y.Map());
    });
    createObject(doc, newObjects.rect);
    expect(() => createObject(doc, newObjects.rect)).toThrow(
      expect.objectContaining({ reason: 'too-many-objects' }),
    );
    expect(objects.size).toBe(MAX_OBJECTS);
  });
});

describe('updateObject', () => {
  it('writes only the changed props', () => {
    const doc = new Y.Doc();
    const id = createObject(doc, newObjects.rect);
    const changed: string[] = [];
    getObjectsMap(doc)
      .get(id)
      ?.observe((event) => changed.push(...event.keysChanged));
    expect(updateObject(doc, id, { x: 1, y: newObjects.rect.y, dashed: true })).toBe(true);
    expect(changed.sort()).toEqual(['dashed', 'x']);
    expect(getObject(doc, id)).toMatchObject({ x: 1, dashed: true });
  });

  it('runs with LOCAL_ORIGIN by default, or the given origin', () => {
    const doc = new Y.Doc();
    const id = createObject(doc, newObjects.rect);
    const origins = recordOrigins(doc);
    updateObject(doc, id, { x: 1 });
    updateObject(doc, id, { x: 2 }, 'server');
    expect(origins).toEqual([LOCAL_ORIGIN, 'server']);
  });

  it('rejects a patch that does not fit the object type, without touching the doc', () => {
    const doc = new Y.Doc();
    const id = createObject(doc, newObjects.rect);
    expect(() => updateObject(doc, id, { x: 5, color: 'butter' })).toThrow(BoardDocError);
    expect(() => updateObject(doc, id, { x: 5, fontSize: 20 })).toThrow(BoardDocError);
    expect(getObject(doc, id)).toMatchObject({ x: newObjects.rect.x, color: 'ink' });
  });

  it.each([
    ['text', { text: 'x' }],
    ['type', { type: 'ellipse' }],
    ['id', { id: 'other' }],
    ['z', { z: 'a9' }],
  ])('rejects a patch to %s without touching the doc', (_, patch) => {
    const doc = new Y.Doc();
    const id = createObject(doc, newObjects.rect);
    const before = getObject(doc, id);
    expect(() => updateObject(doc, id, patch as ObjectPatch)).toThrow(BoardDocError);
    expect(getObject(doc, id)).toEqual(before);
    expect(getObjectText(doc, id)).toBeInstanceOf(Y.Text);
  });

  it('keeps stroke points immutable but lets lines and arrows move theirs (ADR-002)', () => {
    const doc = new Y.Doc();
    const stroke = createObject(doc, newObjects.stroke);
    const arrow = createObject(doc, newObjects.arrow);
    expect(() => updateObject(doc, stroke, { points: [0, 0, 9, 9] })).toThrow(BoardDocError);
    expect(() => updateObject(doc, stroke, { pressure: [1, 1, 1] } as ObjectPatch)).toThrow(
      BoardDocError,
    );
    expect(getObject(doc, stroke)).toMatchObject({ points: newObjects.stroke.points });
    expect(updateObject(doc, stroke, { color: 'ink', x: 50 })).toBe(true);
    expect(updateObject(doc, arrow, { points: [0, 0, 9, 9] })).toBe(true);
    expect(getObject(doc, arrow)).toMatchObject({ points: [0, 0, 9, 9] });
  });

  it('returns false for a missing object', () => {
    expect(updateObject(new Y.Doc(), 'nope', { x: 1 })).toBe(false);
  });
});

describe('updateObjects', () => {
  it('patches several objects in one transaction and counts the ones that existed', () => {
    const doc = new Y.Doc();
    const a = createObject(doc, newObjects.rect);
    const b = createObject(doc, newObjects.sticky);
    const origins = recordOrigins(doc);
    const count = updateObjects(doc, [
      { id: a, patch: { x: 1, y: 2 } },
      { id: 'gone', patch: { x: 3 } },
      { id: b, patch: { w: 300, rotation: 15 } },
    ]);
    expect(count).toBe(2);
    expect(origins).toEqual([LOCAL_ORIGIN]);
    expect(getObject(doc, a)).toMatchObject({ x: 1, y: 2 });
    expect(getObject(doc, b)).toMatchObject({ w: 300, rotation: 15 });
  });

  it('writes nothing when no prop changes', () => {
    const doc = new Y.Doc();
    const id = createObject(doc, newObjects.rect);
    const origins = recordOrigins(doc);
    expect(updateObjects(doc, [{ id, patch: { x: newObjects.rect.x } }])).toBe(1);
    expect(origins).toEqual([]);
  });

  it('checks every patch before writing any', () => {
    const doc = new Y.Doc();
    const a = createObject(doc, newObjects.rect);
    const b = createObject(doc, newObjects.rect);
    expect(() =>
      updateObjects(doc, [
        { id: a, patch: { x: 99 } },
        { id: b, patch: { w: -1 } },
      ]),
    ).toThrow(BoardDocError);
    expect(getObject(doc, a)).toMatchObject({ x: newObjects.rect.x });
  });
});

describe('deleteObjects', () => {
  it('removes the objects in one transaction and counts the ones that existed', () => {
    const doc = new Y.Doc();
    const a = createObject(doc, newObjects.rect);
    const b = createObject(doc, newObjects.sticky);
    const c = createObject(doc, newObjects.stroke);
    const origins = recordOrigins(doc);
    expect(deleteObjects(doc, [a, c, 'missing', a])).toBe(2);
    expect(getObjectsSorted(doc).map((o) => o.id)).toEqual([b]);
    expect(origins).toEqual([LOCAL_ORIGIN]);
  });

  it('does nothing when no object exists', () => {
    const doc = new Y.Doc();
    const origins = recordOrigins(doc);
    expect(deleteObjects(doc, ['missing'])).toBe(0);
    expect(origins).toEqual([]);
  });
});

describe('duplicateObjects', () => {
  it('copies props and text, shifted, with new ids, on top in the original order', () => {
    const doc = new Y.Doc();
    const back = createObject(doc, newObjects.sticky);
    const middle = createObject(doc, newObjects.rect);
    const front = createObject(doc, newObjects.arrow);
    const origins = recordOrigins(doc);

    const copies = duplicateObjects(doc, [front, back, 'missing']);

    expect(origins).toEqual([LOCAL_ORIGIN]);
    expect(copies).toHaveLength(2);
    const [frontCopy, backCopy] = copies.map((id) => getObject(doc, id));
    expect(frontCopy).toEqual({
      ...newObjects.arrow,
      id: copies[0],
      x: newObjects.arrow.x + DUPLICATE_OFFSET.x,
      y: newObjects.arrow.y + DUPLICATE_OFFSET.y,
      z: expect.any(String),
    });
    expect(backCopy).toMatchObject({ text: newObjects.sticky.text, color: 'butter' });
    expect(getObjectsSorted(doc).map((o) => o.id)).toEqual([
      back,
      middle,
      front,
      ...copies.reverse(),
    ]);
  });

  it('gives the copy its own Y.Text', () => {
    const doc = new Y.Doc();
    const source = createObject(doc, newObjects.sticky);
    const [copy = ''] = duplicateObjects(doc, [source], { x: 0, y: 0 });
    getObjectText(doc, copy)?.insert(0, 'copy: ');
    expect(getObject(doc, source)).toMatchObject({ text: newObjects.sticky.text });
  });

  it(`refuses to go past ${MAX_OBJECTS} objects`, () => {
    const doc = new Y.Doc();
    const objects = getObjectsMap(doc);
    doc.transact(() => {
      for (let i = 0; i < MAX_OBJECTS - 2; i++) objects.set(`o${i}`, new Y.Map());
    });
    const ids = [createObject(doc, newObjects.rect), createObject(doc, newObjects.rect)];
    expect(() => duplicateObjects(doc, ids)).toThrow(BoardDocError);
    expect(objects.size).toBe(MAX_OBJECTS);
  });
});

describe('getObjectsSorted', () => {
  it('skips entries that do not match the schema', () => {
    const doc = new Y.Doc();
    const id = createObject(doc, newObjects.sticky);
    const objects = getObjectsMap(doc);
    const plainText = new Y.Map<unknown>();
    objects.set('plain-text', plainText);
    plainText.set('type', 'sticky');
    for (const [key, value] of Object.entries({ ...newObjects.sticky, z: 'a5' })) {
      if (key !== 'type') plainText.set(key, value);
    }
    objects.set('junk', new Y.Map());
    expect(getObjectsSorted(doc).map((o) => o.id)).toEqual([id]);
  });

  it.each([
    ['a Y.XmlText', () => new Y.XmlText('hello')],
    [
      'an embed',
      () => {
        const text = new Y.Text('hello');
        text.insertEmbed(5, { image: 'x'.repeat(20_000) });
        return text;
      },
    ],
    [
      'formatted text',
      () => {
        const text = new Y.Text();
        text.insert(0, 'hello', { bold: true });
        return text;
      },
    ],
  ])('skips a note whose text is %s', (_, makeText) => {
    const doc = new Y.Doc();
    const id = createObject(doc, newObjects.sticky);
    getObjectsMap(doc).get(id)?.set('text', makeText());
    expect(getObject(doc, id)).toBeNull();
    expect(getObjectText(doc, id)).toBeNull();
    expect(getObjectsSorted(doc)).toEqual([]);
  });

  it('skips a note once someone formats its text', () => {
    const doc = new Y.Doc();
    const id = createObject(doc, newObjects.sticky);
    getObjectText(doc, id)?.format(0, 4, { bold: true });
    expect(getObject(doc, id)).toBeNull();
  });

  it.each([
    ['color as a Y.Text', 'color', () => new Y.Text('ink')],
    ['points as a Y.Array', 'points', () => Y.Array.from([0, 0, 10, 10])],
    ['x as a Y.Map', 'x', () => new Y.Map()],
  ])('skips an object with %s', (_, key, makeValue) => {
    const doc = new Y.Doc();
    const id = createObject(doc, key === 'points' ? newObjects.line : newObjects.rect);
    getObjectsMap(doc).get(id)?.set(key, makeValue());
    expect(getObject(doc, id)).toBeNull();
    expect(getObjectsSorted(doc)).toEqual([]);
  });
});
