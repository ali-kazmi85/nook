import {
  createObject,
  deleteObjects,
  getObjectsMap,
  getObjectText,
  bringToFront,
  updateObject,
  type NewBoardObject,
} from '@nook/shared';
import { describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { createObjectStore } from './objectStore';

const note: NewBoardObject = {
  type: 'sticky',
  x: 0,
  y: 0,
  w: 200,
  h: 200,
  rotation: 0,
  text: 'hi',
  color: 'butter',
  fontSize: 16,
};

describe('createObjectStore', () => {
  it('starts with the objects already in the doc, back to front', () => {
    const doc = new Y.Doc();
    const a = createObject(doc, note);
    const b = createObject(doc, { ...note, x: 300 });
    bringToFront(doc, [a]);
    const store = createObjectStore(doc);
    expect(store.getSnapshot().map((o) => o.id)).toEqual([b, a]);
  });

  it('keeps unchanged objects and the snapshot itself stable', () => {
    const doc = new Y.Doc();
    const a = createObject(doc, note);
    const b = createObject(doc, { ...note, x: 300 });
    const store = createObjectStore(doc);
    const before = store.getSnapshot();
    expect(store.getSnapshot()).toBe(before);

    updateObject(doc, b, { x: 400 });
    const after = store.getSnapshot();
    expect(after).not.toBe(before);
    expect(after.find((o) => o.id === a)).toBe(before.find((o) => o.id === a));
    expect(after.find((o) => o.id === b)).toMatchObject({ x: 400 });
  });

  it('picks up text edits inside an object', () => {
    const doc = new Y.Doc();
    const a = createObject(doc, note);
    const store = createObjectStore(doc);
    getObjectText(doc, a)?.insert(2, ' there');
    expect(store.getSnapshot()[0]).toMatchObject({ text: 'hi there' });
  });

  it('notifies on adds and deletes, including remote ones', () => {
    const doc = new Y.Doc();
    const store = createObjectStore(doc);
    const listener = vi.fn();
    store.subscribe(listener);

    const remote = new Y.Doc();
    const id = createObject(remote, note);
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(remote), 'remote');
    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot().map((o) => o.id)).toEqual([id]);

    deleteObjects(doc, [id]);
    expect(listener).toHaveBeenCalledTimes(2);
    expect(store.getSnapshot()).toEqual([]);
  });

  it('skips invalid objects', () => {
    const doc = new Y.Doc();
    const store = createObjectStore(doc);
    const bad = new Y.Map<unknown>();
    bad.set('type', 'sticky');
    getObjectsMap(doc).set('bad', bad);
    expect(store.getSnapshot()).toEqual([]);
  });

  it('stops notifying after unsubscribe', () => {
    const doc = new Y.Doc();
    const store = createObjectStore(doc);
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);
    unsubscribe();
    createObject(doc, note);
    expect(listener).not.toHaveBeenCalled();
    expect(store.getSnapshot()).toHaveLength(1);
  });
});
