import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { createObject } from './objects';
import { bringToFront, sendToBack } from './order';
import { compareObjects, getObjectsSorted, LOCAL_ORIGIN } from './read';
import { newObjects } from './testFixtures';

function board(count: number) {
  const doc = new Y.Doc();
  const ids = Array.from({ length: count }, () => createObject(doc, newObjects.rect));
  const order = () => getObjectsSorted(doc).map((o) => o.id);
  return { doc, ids, order };
}

describe('bringToFront / sendToBack', () => {
  it('brings objects to the front, keeping their relative order', () => {
    const { doc, ids, order } = board(4);
    const [a = '', b = '', c = '', d = ''] = ids;
    bringToFront(doc, [c, a]);
    expect(order()).toEqual([b, d, a, c]);
  });

  it('sends objects to the back, keeping their relative order', () => {
    const { doc, ids, order } = board(4);
    const [a = '', b = '', c = '', d = ''] = ids;
    sendToBack(doc, [d, b]);
    expect(order()).toEqual([b, d, a, c]);
  });

  it('runs in one transaction with LOCAL_ORIGIN, and ignores missing ids', () => {
    const { doc, ids } = board(3);
    const origins: unknown[] = [];
    doc.on('afterTransaction', (t) => origins.push(t.origin));
    bringToFront(doc, [...ids, 'missing']);
    sendToBack(doc, ['missing']);
    sendToBack(doc, ids, 'other');
    expect(origins).toEqual([LOCAL_ORIGIN, 'other']);
  });
});

describe('compareObjects', () => {
  it('orders by z and breaks ties by id', () => {
    const objects = [
      { id: 'b', z: 'a1' },
      { id: 'a', z: 'a1' },
      { id: 'c', z: 'a0' },
    ];
    expect(objects.sort(compareObjects).map((o) => o.id)).toEqual(['c', 'a', 'b']);
  });
});
