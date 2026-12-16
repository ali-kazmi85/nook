import {
  createObject,
  getObject,
  getObjectsSorted,
  getObjectText,
  LOCAL_ORIGIN,
  updateObject,
  type NewBoardObject,
} from '@nook/shared';
import { describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { CAPTURE_TIMEOUT, historyFor, UndoHistory } from './undoHistory';

const note = (x: number): NewBoardObject => ({
  type: 'sticky',
  x,
  y: 0,
  w: 200,
  h: 200,
  rotation: 0,
  text: '',
  color: 'butter',
  fontSize: 16,
});

const ids = (doc: Y.Doc) => getObjectsSorted(doc).map((object) => object.id);

/** Two peers, each sending its updates straight to the other, like the sync gateway. */
function connectedPeers() {
  const a = new Y.Doc();
  const b = new Y.Doc();
  a.on('update', (update: Uint8Array, origin: unknown) => {
    if (origin !== b) Y.applyUpdate(b, update, a);
  });
  b.on('update', (update: Uint8Array, origin: unknown) => {
    if (origin !== a) Y.applyUpdate(a, update, b);
  });
  return [a, b] as const;
}

/** A short capture timeout, so tests can wait past it on the real clock. */
const TIMEOUT = 25;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const history = (doc: Y.Doc) => new UndoHistory(doc, TIMEOUT);

describe('UndoHistory: per participant (ADR-005)', () => {
  it('A creates, B creates, A undoes: only A’s object disappears, on both docs', () => {
    const [a, b] = connectedPeers();
    const undo = history(a);
    const fromA = createObject(a, note(0));
    const fromB = createObject(b, note(300));
    expect(ids(b).sort()).toEqual([fromA, fromB].sort());

    expect(undo.undo()).toBe(true);
    expect(ids(a)).toEqual([fromB]);
    expect(ids(b)).toEqual([fromB]);

    expect(undo.redo()).toBe(true);
    expect(ids(a).sort()).toEqual([fromA, fromB].sort());
    expect(ids(b).sort()).toEqual([fromA, fromB].sort());
  });

  it('has nothing to undo after only remote changes', () => {
    const [a, b] = connectedPeers();
    const undo = history(a);
    createObject(b, note(0));
    expect(undo.getSnapshot()).toEqual({ canUndo: false, canRedo: false });
    expect(undo.undo()).toBe(false);
    expect(ids(a)).toHaveLength(1);
  });

  it('undoes a local edit without reverting a remote edit to another field', () => {
    const [a, b] = connectedPeers();
    const id = createObject(b, note(0));
    const undo = history(a);
    updateObject(a, id, { x: 50 });
    updateObject(b, id, { color: 'sage' });
    undo.undo();
    expect(getObject(b, id)).toMatchObject({ x: 0, color: 'sage' });
  });
});

describe('UndoHistory: steps', () => {
  it('merges changes within the capture timeout and splits ones further apart', async () => {
    const doc = new Y.Doc();
    const undo = history(doc);
    const id = createObject(doc, note(0));
    await pause(TIMEOUT * 2);
    updateObject(doc, id, { x: 10 });
    updateObject(doc, id, { x: 20 });

    undo.undo();
    expect(getObject(doc, id)?.x).toBe(0);
    undo.undo();
    expect(getObject(doc, id)).toBeNull();
  });

  it('keeps a gesture one step however long it pauses, and starts a new one', async () => {
    const doc = new Y.Doc();
    const undo = history(doc);
    const id = createObject(doc, note(0));
    undo.beginStep();
    updateObject(doc, id, { x: 10 });
    await pause(TIMEOUT * 4);
    updateObject(doc, id, { x: 20 });
    undo.endStep();
    updateObject(doc, id, { x: 30 });

    undo.undo();
    expect(getObject(doc, id)?.x).toBe(20);
    undo.undo();
    expect(getObject(doc, id)?.x).toBe(0);
    undo.undo();
    expect(getObject(doc, id)).toBeNull();
  });

  it('makes a discrete change its own step, even right after another', () => {
    const doc = new Y.Doc();
    const undo = history(doc);
    const id = createObject(doc, note(0));
    undo.step(() => updateObject(doc, id, { color: 'sage' }));
    undo.undo();
    expect(getObject(doc, id)).toMatchObject({ color: 'butter' });
  });

  it('closes a step even when its change throws', () => {
    const doc = new Y.Doc();
    const undo = history(doc);
    expect(() =>
      undo.step(() => {
        throw new Error('refused');
      }),
    ).toThrow('refused');
    createObject(doc, note(0));
    expect(undo.undo()).toBe(true);
  });

  it('does not undo or redo while a step is open', () => {
    const doc = new Y.Doc();
    const undo = history(doc);
    createObject(doc, note(0));
    undo.beginStep();
    expect(undo.undo()).toBe(false);
    expect(ids(doc)).toHaveLength(1);
    undo.endStep();
    expect(undo.undo()).toBe(true);
  });
});

describe('UndoHistory: text drafts', () => {
  function draft(doc: Y.Doc, undo: UndoHistory) {
    undo.beginStep();
    const id = createObject(
      doc,
      {
        type: 'text',
        x: 0,
        y: 0,
        w: 240,
        h: 24,
        rotation: 0,
        text: '',
        color: 'ink',
        fontSize: 16,
      },
      LOCAL_ORIGIN,
    );
    undo.beginDraft(id);
    undo.endStep();
    return id;
  }

  it('takes back a discarded draft, typing and all, leaving no trace in the history', async () => {
    const doc = new Y.Doc();
    const undo = history(doc);
    const kept = createObject(doc, note(500));
    await pause(TIMEOUT * 2);
    const id = draft(doc, undo);
    getObjectText(doc, id)?.insert(0, 'x');
    await pause(TIMEOUT * 2);
    getObjectText(doc, id)?.delete(0, 1);

    expect(undo.discardDraft(id)).toBe(true);
    expect(ids(doc)).toEqual([kept]);
    expect(undo.getSnapshot()).toEqual({ canUndo: true, canRedo: false });
    // The next undo is the step before the draft, not an invisible empty box.
    expect(undo.undo()).toBe(true);
    expect(ids(doc)).toEqual([]);
    expect(undo.redo()).toBe(true);
    expect(ids(doc)).toEqual([kept]);
    expect(undo.getSnapshot()).toEqual({ canUndo: true, canRedo: false });
  });

  it('undoes a kept draft, with everything typed into it, in one step', async () => {
    const doc = new Y.Doc();
    const undo = history(doc);
    const id = draft(doc, undo);
    getObjectText(doc, id)?.insert(0, 'Hello');
    await pause(TIMEOUT * 2);
    getObjectText(doc, id)?.insert(5, ' there');
    undo.endDraft(id);

    undo.undo();
    expect(ids(doc)).toEqual([]);
    expect(undo.getSnapshot()).toEqual({ canUndo: false, canRedo: true });
    undo.redo();
    expect(getObject(doc, id)).toMatchObject({ text: 'Hello there' });
  });

  // A canvas press starts its gesture (pointerdown) before the editor's blur ends the draft.
  it('keeps a gesture that ends a kept draft a step of its own', async () => {
    const doc = new Y.Doc();
    const undo = history(doc);
    const other = createObject(doc, note(500));
    await pause(TIMEOUT * 2);
    const id = draft(doc, undo);
    getObjectText(doc, id)?.insert(0, 'Hi');
    await pause(TIMEOUT * 2);
    undo.beginStep();
    undo.endDraft(id);
    updateObject(doc, other, { x: 900 });
    undo.endStep();

    undo.undo();
    expect(getObject(doc, other)?.x).toBe(500);
    expect(getObject(doc, id)).toMatchObject({ text: 'Hi' });
    undo.undo();
    expect(ids(doc)).toEqual([other]);
  });

  it('keeps a gesture that ends a discarded draft a step of its own', async () => {
    const doc = new Y.Doc();
    const undo = history(doc);
    const first = createObject(doc, note(0));
    await pause(TIMEOUT * 2);
    const other = createObject(doc, note(500));
    await pause(TIMEOUT * 2);
    const id = draft(doc, undo);
    await pause(TIMEOUT * 2);
    undo.beginStep();
    expect(undo.discardDraft(id)).toBe(true);
    updateObject(doc, other, { x: 900 });
    undo.endStep();

    undo.undo();
    expect(getObject(doc, other)?.x).toBe(500);
    expect(ids(doc).sort()).toEqual([first, other].sort());
    undo.undo();
    expect(ids(doc)).toEqual([first]);
  });

  it('leaves the removal to the caller when something was recorded after the draft', () => {
    const doc = new Y.Doc();
    const undo = history(doc);
    const other = createObject(doc, note(500));
    const id = draft(doc, undo);
    undo.step(() => updateObject(doc, other, { x: 900 }));
    expect(undo.discardDraft(id)).toBe(false);
    expect(getObject(doc, id)).not.toBeNull();
    // The draft has ended all the same.
    expect(undo.undo()).toBe(true);
  });

  it('ignores the end of a draft it is not holding, and blocks undo while one is open', () => {
    const doc = new Y.Doc();
    const undo = history(doc);
    const id = draft(doc, undo);
    undo.endDraft('other');
    expect(undo.discardDraft('other')).toBe(false);
    expect(undo.undo()).toBe(false);
    undo.endDraft(id);
    expect(undo.discardDraft(id)).toBe(false);
    expect(undo.undo()).toBe(true);
  });
});

describe('UndoHistory: bursts', () => {
  it('merges a burst of the same kind, but never into an earlier, different change', () => {
    const doc = new Y.Doc();
    const undo = history(doc);
    const id = createObject(doc, note(0));
    undo.burst('nudge', () => updateObject(doc, id, { x: 1 }));
    undo.burst('nudge', () => updateObject(doc, id, { x: 2 }));
    undo.step(() => updateObject(doc, id, { color: 'sage' }));
    undo.burst('nudge', () => updateObject(doc, id, { x: 3 }));

    undo.undo();
    expect(getObject(doc, id)).toMatchObject({ x: 2, color: 'sage' });
    undo.undo();
    expect(getObject(doc, id)).toMatchObject({ x: 2, color: 'butter' });
    undo.undo();
    expect(getObject(doc, id)).toMatchObject({ x: 0 });
    undo.undo();
    expect(getObject(doc, id)).toBeNull();
  });
});

describe('UndoHistory: selection and state', () => {
  it('restores the selection a step had on undo, and the one before undo on redo', async () => {
    const doc = new Y.Doc();
    const undo = history(doc);
    const id = createObject(doc, note(0));
    await pause(TIMEOUT * 2);
    let selection: readonly string[] = [id];
    const restored: (readonly string[])[] = [];
    const unbind = undo.bindSelection({
      get: () => selection,
      restore: (next) => {
        restored.push(next);
        selection = next;
      },
    });
    doc.transact(() => doc.getMap('objects').delete(id), LOCAL_ORIGIN);
    selection = [];

    undo.undo();
    expect(restored).toEqual([[id]]);
    undo.redo();
    expect(restored).toEqual([[id], []]);

    unbind();
    undo.undo();
    expect(restored).toHaveLength(2);
  });

  it('restores only objects that still exist', async () => {
    const [a, b] = connectedPeers();
    const undo = history(a);
    const mine = createObject(a, note(0));
    const theirs = createObject(b, note(300));
    await pause(TIMEOUT * 2);
    let restored: readonly string[] = [];
    undo.bindSelection({
      get: () => [mine, theirs],
      restore: (next) => {
        restored = next;
      },
    });
    updateObject(a, mine, { x: 50 });
    b.transact(() => b.getMap('objects').delete(theirs));
    undo.undo();
    expect(restored).toEqual([mine]);
  });

  it('tells subscribers when undo or redo become possible', () => {
    const doc = new Y.Doc();
    const undo = history(doc);
    const listener = vi.fn();
    const unsubscribe = undo.subscribe(listener);
    createObject(doc, note(0));
    expect(undo.getSnapshot()).toEqual({ canUndo: true, canRedo: false });
    undo.undo();
    expect(undo.getSnapshot()).toEqual({ canUndo: false, canRedo: true });
    expect(listener).toHaveBeenCalledTimes(2);

    // Snapshots keep their identity while nothing changes, for useSyncExternalStore.
    const snapshot = undo.getSnapshot();
    createObject(new Y.Doc(), note(0));
    expect(undo.getSnapshot()).toBe(snapshot);
    unsubscribe();
    undo.redo();
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('merges with ADR-005’s 500 ms by default', async () => {
    const doc = new Y.Doc();
    const undo = historyFor(doc);
    const id = createObject(doc, note(0));
    await pause(TIMEOUT * 2);
    updateObject(doc, id, { x: 10 });
    expect(CAPTURE_TIMEOUT).toBe(500);
    undo.undo();
    expect(getObject(doc, id)).toBeNull();
  });

  it('keeps one history per doc', () => {
    const doc = new Y.Doc();
    expect(historyFor(doc)).toBe(historyFor(doc));
    expect(historyFor(new Y.Doc())).not.toBe(historyFor(doc));
  });
});
