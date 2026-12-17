import { useEffect, useState, useSyncExternalStore } from 'react';
import { IndexeddbPersistence } from 'y-indexeddb';
import type * as Y from 'yjs';
import { exposeBoardForTests, exposePersistenceForTests } from '@/canvas/testHooks';
import { BoardDocSession, type BoardDoc, type DocAttachment } from './boardDocSession';

/** IndexedDB database holding this browser's copy of a board. */
export function boardCacheName(slug: string): string {
  return `nook:board:${slug}`;
}

/**
 * Opens (creating if needed) the board's own database and closes it again; true if
 * that worked. y-indexeddb doesn't handle a failed open: its internal promises reject
 * unhandled and `whenSynced` never resolves. So it only gets a database that has just
 * opened, which rules out private modes, disabled storage, quota, corruption and
 * version errors on this database. It narrows the window but can't close it: if the
 * open fails after the probe (storage cleared in between), y-indexeddb's rejection
 * is still unhandled. A new database gets y-indexeddb's own stores
 * (`updates` with auto-increment keys, `custom`), as its first open would create them.
 */
export function openBoardCache(name: string): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const request = indexedDB.open(name);
      request.onupgradeneeded = () => {
        // Mirrors y-indexeddb 9.0.12 (pinned): its constructor in y-indexeddb.js calls
        // idb.createStores with [['updates', { autoIncrement: true }], ['custom']].
        // Re-check this schema whenever y-indexeddb is upgraded.
        const db = request.result;
        if (!db.objectStoreNames.contains('updates')) {
          db.createObjectStore('updates', { autoIncrement: true });
        }
        if (!db.objectStoreNames.contains('custom')) db.createObjectStore('custom');
      };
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

const ignore = () => undefined;

/** Caches the doc in IndexedDB, or resolves to null (in memory only) when it can't. */
async function attachCache(slug: string, doc: Y.Doc): Promise<DocAttachment | null> {
  const name = boardCacheName(slug);
  if (typeof indexedDB === 'undefined' || !(await openBoardCache(name)) || doc.isDestroyed) {
    return null;
  }
  const persistence = new IndexeddbPersistence(name, doc);
  exposePersistenceForTests(persistence);
  return {
    destroy: () => persistence.destroy().catch(ignore),
  };
}

/**
 * The board's Y.Doc, cached in IndexedDB (y-indexeddb) so it survives a reload and
 * works offline, and its Awareness. `useBoardSync` keeps both in sync with everyone
 * else on the board; edits made offline stay in the cache until it reconnects. The
 * doc, its awareness and its cache are destroyed together when the board closes.
 */
export function useBoardDoc(slug: string): BoardDoc {
  const [session] = useState(() => new BoardDocSession((doc) => attachCache(slug, doc)));
  const board = useSyncExternalStore(session.subscribe, session.getSnapshot);

  useEffect(() => exposeBoardForTests(board), [board]);

  return board;
}
