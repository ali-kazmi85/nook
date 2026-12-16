import {
  BoardDocError,
  createObject,
  getObject,
  getObjectsMap,
  getObjectsSorted,
  MAX_OBJECTS,
} from '@nook/shared';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import type { KeyInput } from './gestures';
import { runSelectionShortcut, selectionShortcut } from './selectionShortcuts';

const key = (k: string, code: string, mods: Partial<KeyInput> = {}): KeyInput => ({
  key: k,
  code,
  shiftKey: false,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  ...mods,
});

describe('selectionShortcut', () => {
  it('maps Delete, Backspace, ⌘D, ⌘A and the arrows', () => {
    expect(selectionShortcut(key('Delete', 'Delete'))).toEqual({ kind: 'delete' });
    expect(selectionShortcut(key('Backspace', 'Backspace'))).toEqual({ kind: 'delete' });
    expect(selectionShortcut(key('d', 'KeyD', { metaKey: true }))).toEqual({ kind: 'duplicate' });
    expect(selectionShortcut(key('d', 'KeyD', { ctrlKey: true }))).toEqual({ kind: 'duplicate' });
    expect(selectionShortcut(key('a', 'KeyA', { metaKey: true }))).toEqual({ kind: 'select-all' });
    expect(selectionShortcut(key('ArrowLeft', 'ArrowLeft'))).toEqual({
      kind: 'nudge',
      dx: -1,
      dy: 0,
    });
    expect(selectionShortcut(key('ArrowDown', 'ArrowDown', { shiftKey: true }))).toEqual({
      kind: 'nudge',
      dx: 0,
      dy: 10,
    });
  });

  it('follows the typed letter, falling back to the physical key on non-Latin layouts', () => {
    // Dvorak: the key typing "d" sits where QWERTY has H.
    expect(selectionShortcut(key('d', 'KeyH', { metaKey: true }))).toEqual({ kind: 'duplicate' });
    expect(selectionShortcut(key('в', 'KeyD', { metaKey: true }))).toEqual({ kind: 'duplicate' });
  });

  it('leaves other keys and modifier combinations alone', () => {
    expect(selectionShortcut(key('d', 'KeyD'))).toBeNull();
    expect(selectionShortcut(key('d', 'KeyD', { metaKey: true, shiftKey: true }))).toBeNull();
    expect(selectionShortcut(key('ArrowUp', 'ArrowUp', { altKey: true }))).toBeNull();
    expect(selectionShortcut(key('ArrowUp', 'ArrowUp', { metaKey: true }))).toBeNull();
    expect(selectionShortcut(key('c', 'KeyC', { metaKey: true }))).toBeNull();
  });
});

describe('runSelectionShortcut', () => {
  function board() {
    const doc = new Y.Doc();
    const base = {
      type: 'rect',
      w: 10,
      h: 10,
      rotation: 0,
      text: '',
      color: 'ink',
      dashed: false,
    } as const;
    const a = createObject(doc, { ...base, x: 0, y: 0 });
    const b = createObject(doc, { ...base, x: 50, y: 0 });
    return { doc, a, b, objects: () => getObjectsSorted(doc) };
  }

  it('deletes the selection and clears it', () => {
    const { doc, a, b, objects } = board();
    expect(runSelectionShortcut(doc, objects(), [a], { kind: 'delete' })).toEqual([]);
    expect(objects().map((o) => o.id)).toEqual([b]);
  });

  it('duplicates the selection and selects the copies', () => {
    const { doc, a, objects } = board();
    const copies = runSelectionShortcut(doc, objects(), [a], { kind: 'duplicate' });
    expect(copies).toHaveLength(1);
    expect(getObject(doc, copies[0] ?? '')).toMatchObject({ x: 16, y: 16 });
  });

  it('selects every object', () => {
    const { doc, a, b, objects } = board();
    expect(runSelectionShortcut(doc, objects(), [], { kind: 'select-all' })).toEqual([a, b]);
  });

  it('nudges the selection in one transaction', () => {
    const { doc, a, b, objects } = board();
    let transactions = 0;
    doc.on('afterTransaction', () => transactions++);
    runSelectionShortcut(doc, objects(), [a, b], { kind: 'nudge', dx: 10, dy: -1 });
    expect(transactions).toBe(1);
    expect(getObject(doc, a)).toMatchObject({ x: 10, y: -1 });
    expect(getObject(doc, b)).toMatchObject({ x: 60, y: -1 });
  });

  it('throws when a duplicate would pass the object limit', () => {
    const { doc, a, objects } = board();
    // Placeholder entries count towards the limit without being valid objects.
    const map = getObjectsMap(doc);
    doc.transact(() => {
      for (let i = 2; i < MAX_OBJECTS; i++) map.set(`o${i}`, new Y.Map());
    });
    expect(() => runSelectionShortcut(doc, objects(), [a], { kind: 'duplicate' })).toThrow(
      BoardDocError,
    );
  });
});
