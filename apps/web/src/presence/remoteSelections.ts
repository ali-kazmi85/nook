import type { ParticipantColor } from '@nook/shared';
import type { Awareness } from 'y-protocols/awareness';
import { changedOthers, type AwarenessChange } from './participants';
import { parsedState } from './parsedState';

/** What someone else has selected or is editing (RT-05), from their presence. */
export interface RemoteSelection {
  clientId: number;
  participantId: string;
  name: string;
  color: ParticipantColor;
  /** The objects outlined in their color: their selection, and the one they are editing. */
  ids: readonly string[];
  /** The object whose text they are editing, tagged "<name> is editing". */
  editing: string | null;
}

const NONE: readonly RemoteSelection[] = [];

/**
 * Others' selections and text edits, checked like any input (rule 5). This participant's
 * other tabs are left out, like their pointers: those are the viewer's own. The same
 * empty array whenever nobody else has anything selected.
 */
export function remoteSelections(
  awareness: Awareness,
  selfId: string | null,
): readonly RemoteSelection[] {
  const result: RemoteSelection[] = [];
  for (const [clientId, state] of awareness.getStates()) {
    if (clientId === awareness.clientID) continue;
    const { identity, selection, editing } = parsedState(state);
    if (!identity || identity.participantId === selfId) continue;
    const ids = editing && !selection.includes(editing) ? [...selection, editing] : selection;
    if (ids.length === 0) continue;
    result.push({ clientId, ...identity, ids, editing });
  }
  return result.length > 0 ? result : NONE;
}

function sameIds(a: readonly string[], b: readonly string[]): boolean {
  return a === b || (a.length === b.length && a.every((id, i) => id === b[i]));
}

function sameSelections(a: readonly RemoteSelection[], b: readonly RemoteSelection[]): boolean {
  return (
    a.length === b.length &&
    a.every((s, i) => {
      const t = b[i];
      return (
        t !== undefined &&
        s.clientId === t.clientId &&
        s.participantId === t.participantId &&
        s.name === t.name &&
        s.color === t.color &&
        s.editing === t.editing &&
        sameIds(s.ids, t.ids)
      );
    })
  );
}

/**
 * `remoteSelections` as a `useSyncExternalStore` source. Cursors change others' presence
 * many times a second; the snapshot only changes when a selection, an edit or who
 * holds them does, so cursor moves don't re-render the canvas.
 */
export function createRemoteSelectionStore(awareness: Awareness, selfId: string | null) {
  let snapshot = remoteSelections(awareness, selfId);
  /** Recomputes the snapshot; true if it changed. */
  function refresh(): boolean {
    const next = remoteSelections(awareness, selfId);
    if (sameSelections(snapshot, next)) return false;
    snapshot = next;
    return true;
  }
  return {
    subscribe(onChange: () => void): () => void {
      // Whatever changed before subscribing shows up in the snapshot React reads next.
      refresh();
      function onAwarenessChange(change: AwarenessChange) {
        if (changedOthers(awareness, change) && refresh()) onChange();
      }
      awareness.on('change', onAwarenessChange);
      return () => awareness.off('change', onAwarenessChange);
    },
    getSnapshot(): readonly RemoteSelection[] {
      return snapshot;
    },
  };
}

/** One remote outline to draw: an object someone else has selected, in their color. */
export interface RemoteOutline<T extends { id: string }> {
  key: string;
  object: T;
  color: ParticipantColor;
}

/** An object someone else is editing, with everyone editing it (usually one). */
export interface RemoteEdit<T extends { id: string }> {
  object: T;
  editors: readonly Pick<RemoteSelection, 'participantId' | 'name' | 'color'>[];
}

/**
 * The outlines to draw among `objects` (the visible ones), back to front, so the cost
 * follows what is on screen rather than how much someone selected. Ids of objects that
 * aren't there (deleted, or culled) draw nothing.
 */
export function remoteOutlines<T extends { id: string }>(
  objects: readonly T[],
  selections: readonly RemoteSelection[],
): RemoteOutline<T>[] {
  if (selections.length === 0) return [];
  const result: RemoteOutline<T>[] = [];
  const sets = selections.map((selection) => ({ selection, ids: new Set(selection.ids) }));
  for (const object of objects) {
    for (const { selection, ids } of sets) {
      if (ids.has(object.id)) {
        result.push({ key: `${selection.clientId}:${object.id}`, object, color: selection.color });
      }
    }
  }
  return result;
}

/** The objects among `objects` that others are editing, each with its editors. */
export function remoteEdits<T extends { id: string }>(
  objects: readonly T[],
  selections: readonly RemoteSelection[],
): RemoteEdit<T>[] {
  const editors = new Map<string, RemoteEdit<T>['editors'][number][]>();
  for (const { participantId, name, color, editing } of selections) {
    if (editing === null) continue;
    const list = editors.get(editing) ?? [];
    // One tag per person, however many of their tabs edit it.
    if (!list.some((editor) => editor.participantId === participantId)) {
      list.push({ participantId, name, color });
    }
    editors.set(editing, list);
  }
  if (editors.size === 0) return [];
  const result: RemoteEdit<T>[] = [];
  for (const object of objects) {
    const list = editors.get(object.id);
    if (list) result.push({ object, editors: list });
  }
  return result;
}
