import { participantColors } from '@nook/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applyAwarenessUpdate,
  Awareness,
  encodeAwarenessUpdate,
  removeAwarenessStates,
} from 'y-protocols/awareness';
import * as Y from 'yjs';
import {
  createRemoteSelectionStore,
  remoteEdits,
  remoteOutlines,
  remoteSelections,
  type RemoteSelection,
} from './remoteSelections';

const [, sage, blue, plum] = participantColors;

const open: Awareness[] = [];
function tab(): Awareness {
  const awareness = new Awareness(new Y.Doc());
  open.push(awareness);
  return awareness;
}
afterEach(() => {
  for (const awareness of open.splice(0)) awareness.destroy();
});

/** Sends `from`'s own state to `to`, as the sync gateway would. */
function relay(from: Awareness, to: Awareness) {
  applyAwarenessUpdate(to, encodeAwarenessUpdate(from, [from.clientID]), 'remote');
}

const ada = { participantId: 'p-ada', name: 'Ada', color: blue };

describe('remoteSelections', () => {
  it('reads others’ selection and edit, outlining the edited object too', () => {
    const me = tab();
    const them = tab();
    me.setLocalState({ participantId: 'p-me', name: 'Me', color: sage, selection: ['mine'] });
    them.setLocalState({ ...ada, selection: ['a', 'b'], editing: null });
    relay(them, me);
    expect(remoteSelections(me, 'p-me')).toEqual([
      { clientId: them.clientID, ...ada, ids: ['a', 'b'], editing: null },
    ]);

    them.setLocalState({ ...ada, selection: [], editing: 'n' });
    relay(them, me);
    expect(remoteSelections(me, 'p-me')).toEqual([
      { clientId: them.clientID, ...ada, ids: ['n'], editing: 'n' },
    ]);
  });

  it('leaves out this participant’s other tabs, unjoined tabs and invalid selections', () => {
    const me = tab();
    const twin = tab();
    const anon = tab();
    const bad = tab();
    twin.setLocalState({ participantId: 'p-me', name: 'Me', color: sage, selection: ['a'] });
    anon.setLocalState({ selection: ['a'] });
    bad.setLocalState({ ...ada, selection: 'a', editing: 7 });
    for (const from of [twin, anon, bad]) relay(from, me);
    const none = remoteSelections(me, 'p-me');
    expect(none).toEqual([]);
    // The same empty list each time, so a store built on it doesn't re-render.
    expect(remoteSelections(me, 'p-me')).toBe(none);
  });
});

describe('createRemoteSelectionStore', () => {
  it('changes when a selection or edit does, not when a cursor moves; clears when they leave', () => {
    const me = tab();
    const them = tab();
    const store = createRemoteSelectionStore(me, 'p-me');
    const onChange = vi.fn();
    const unsubscribe = store.subscribe(onChange);

    them.setLocalState({ ...ada, cursor: { x: 0, y: 0 }, selection: ['a'] });
    relay(them, me);
    expect(onChange).toHaveBeenCalledTimes(1);
    const first = store.getSnapshot();
    expect(first.map((s) => s.ids)).toEqual([['a']]);

    them.setLocalStateField('cursor', { x: 5, y: 5 });
    relay(them, me);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot()).toBe(first);

    them.setLocalStateField('editing', 'a');
    relay(them, me);
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(store.getSnapshot()[0]?.editing).toBe('a');

    // Done editing, still selected: the tag goes, the outline stays.
    them.setLocalStateField('editing', null);
    relay(them, me);
    expect(store.getSnapshot()).toMatchObject([{ ids: ['a'], editing: null }]);

    them.setLocalState({ ...ada, selection: [], editing: null });
    relay(them, me);
    expect(onChange).toHaveBeenCalledTimes(4);
    expect(store.getSnapshot()).toEqual([]);

    them.setLocalStateField('selection', ['b']);
    relay(them, me);
    expect(store.getSnapshot()).toHaveLength(1);
    removeAwarenessStates(me, [them.clientID], 'remote');
    expect(store.getSnapshot()).toEqual([]);

    unsubscribe();
    them.setLocalStateField('selection', ['c']);
    relay(them, me);
    expect(onChange).toHaveBeenCalledTimes(6);
  });
});

const selection = (over: Partial<RemoteSelection>): RemoteSelection => ({
  clientId: 1,
  ...ada,
  ids: [],
  editing: null,
  ...over,
});

describe('remoteOutlines', () => {
  it('outlines the listed objects that are there, in each selector’s color, back to front', () => {
    const objects = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
    const outlines = remoteOutlines(objects, [
      selection({ clientId: 1, ids: ['c', 'a', 'gone'] }),
      selection({ clientId: 2, color: plum, ids: ['a'] }),
    ]);
    expect(outlines.map(({ key, object, color }) => [key, object.id, color])).toEqual([
      ['1:a', 'a', blue],
      ['2:a', 'a', plum],
      ['1:c', 'c', blue],
    ]);
    expect(remoteOutlines(objects, [])).toEqual([]);
  });
});

describe('remoteEdits', () => {
  it('tags each edited object once per person editing it', () => {
    const objects = [{ id: 'a' }, { id: 'b' }];
    const edits = remoteEdits(objects, [
      selection({ clientId: 1, ids: ['a'], editing: 'a' }),
      // Ada's second tab, editing the same note: still one tag.
      selection({ clientId: 2, ids: ['a'], editing: 'a' }),
      selection({
        clientId: 3,
        participantId: 'p-omar',
        name: 'Omar',
        color: plum,
        ids: ['a'],
        editing: 'a',
      }),
      selection({ clientId: 4, participantId: 'p-sam', name: 'Sam', ids: ['b'], editing: null }),
      selection({ clientId: 5, participantId: 'p-kim', name: 'Kim', ids: ['x'], editing: 'x' }),
    ]);
    expect(edits).toEqual([
      {
        object: { id: 'a' },
        editors: [
          { participantId: 'p-ada', name: 'Ada', color: blue },
          { participantId: 'p-omar', name: 'Omar', color: plum },
        ],
      },
    ]);
  });
});
