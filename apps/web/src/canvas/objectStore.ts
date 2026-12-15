import { compareObjects, getObject, getObjectsMap, type BoardObject } from '@nook/shared';
import type * as Y from 'yjs';

export interface ObjectStore {
  /** Valid objects back to front. A new array only after a change. */
  getSnapshot(): readonly BoardObject[];
  subscribe(listener: () => void): () => void;
}

/**
 * A selector layer over the board doc for `useSyncExternalStore`. On every change it
 * reparses only the objects that changed and keeps the other objects' references,
 * so memoized renderers of unchanged objects skip re-rendering. It observes the doc
 * for the doc's lifetime; use one store per doc (`useYObjects` does).
 */
export function createObjectStore(doc: Y.Doc): ObjectStore {
  const objects = getObjectsMap(doc);
  const byId = new Map<string, BoardObject>();
  const listeners = new Set<() => void>();
  let snapshot: readonly BoardObject[] = [];

  function reparse(id: string): void {
    const parsed = getObject(doc, id);
    if (parsed) byId.set(id, parsed);
    else byId.delete(id);
  }

  function publish(): void {
    snapshot = [...byId.values()].sort(compareObjects);
  }

  objects.forEach((_, id) => reparse(id));
  publish();
  objects.observeDeep(onChange);

  function onChange(events: Y.YEvent<Y.AbstractType<unknown>>[]): void {
    const changed = new Set<string>();
    for (const event of events) {
      if (event.target === objects) {
        for (const id of event.changes.keys.keys()) changed.add(id);
      } else {
        const id = event.path[0];
        if (typeof id === 'string') changed.add(id);
      }
    }
    if (changed.size === 0) return;
    changed.forEach(reparse);
    publish();
    listeners.forEach((listener) => listener());
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
