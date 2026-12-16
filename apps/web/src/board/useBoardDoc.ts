import { useEffect, useState, useSyncExternalStore } from 'react';
import { IndexeddbPersistence } from 'y-indexeddb';
import type * as Y from 'yjs';
import { exposeDocForTests, exposePersistenceForTests } from '@/canvas/testHooks';
import { BoardDocSession, type DocAttachment } from './boardDocSession';

/** IndexedDB database holding this browser's copy of a board. */
export function boardCacheName(slug: string): string {
  return `nook:board:${slug}`;
}

/** A throwaway database, so probing never creates a board's database without its stores. */
const PROBE_DB = 'nook:probe';

/**
 * Whether IndexedDB can be opened here. y-indexeddb doesn't handle a failed open (its
 * promises reject unhandled and `whenSynced` never resolves), so it is only used
 * after this succeeds. Private modes, disabled storage and quota errors all fail here.
 */
export function indexedDbAvailable(): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const request = indexedDB.open(PROBE_DB);
      request.onsuccess = () => {
        request.result.close();
        resolve(true);
      };
      request.onerror = (event) => {
        event.preventDefault();
        resolve(false);
      };
      request.onblocked = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
}

/** Caches the doc in IndexedDB, or resolves to null (in memory only) when it can't. */
async function attachCache(slug: string, doc: Y.Doc): Promise<DocAttachment | null> {
  if (typeof indexedDB === 'undefined' || !(await indexedDbAvailable()) || doc.isDestroyed) {
    return null;
  }
  const persistence = new IndexeddbPersistence(boardCacheName(slug), doc);
  exposePersistenceForTests(persistence);
  return {
    destroy: () => persistence.destroy().catch(() => undefined),
  };
}

/**
 * The board's Y.Doc, cached in IndexedDB (y-indexeddb) so it survives a reload and
 * works offline. Until the sync client (#20) connects it, this local copy is the
 * whole board. The doc and its cache are destroyed together when the board closes.
 */
export function useBoardDoc(slug: string): Y.Doc {
  const [session] = useState(() => new BoardDocSession((doc) => attachCache(slug, doc)));
  const doc = useSyncExternalStore(session.subscribe, session.getSnapshot);

  useEffect(() => exposeDocForTests(doc), [doc]);

  return doc;
}
