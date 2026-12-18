import type { BoardObject } from '@nook/shared';
import { useSyncExternalStore } from 'react';
import type * as Y from 'yjs';
import { createObjectStore, type ObjectStore } from './objectStore';

const stores = new WeakMap<Y.Doc, ObjectStore>();

function storeFor(doc: Y.Doc): ObjectStore {
  let store = stores.get(doc);
  if (!store) {
    store = createObjectStore(doc);
    stores.set(doc, store);
  }
  return store;
}

/** The board's objects, back to front. Unchanged objects keep their identity. */
export function useYObjects(doc: Y.Doc): readonly BoardObject[] {
  const store = storeFor(doc);
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}

/** Whether the board has no objects. Re-renders only when that changes. */
export function useBoardIsEmpty(doc: Y.Doc): boolean {
  const store = storeFor(doc);
  return useSyncExternalStore(store.subscribe, () => store.getSnapshot().length === 0);
}
