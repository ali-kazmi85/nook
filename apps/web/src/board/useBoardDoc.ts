import { useEffect, useState, useSyncExternalStore } from 'react';
import type * as Y from 'yjs';
import { exposeBoardForTests, exposeCacheForTests } from '@/canvas/testHooks';
import { BoardCache, openCacheDatabase } from './boardCache';
import { BoardDocSession, type BoardDoc, type DocAttachment } from './boardDocSession';
import { boardCacheName } from './cacheName';

/**
 * Caches the doc in IndexedDB, or resolves to null (in memory only) when it can't.
 * `onUnavailable` hears when it can't, or when the cache detaches later.
 */
async function attachCache(
  slug: string,
  doc: Y.Doc,
  onUnavailable: () => void,
): Promise<DocAttachment | null> {
  const db =
    typeof indexedDB === 'undefined' ? null : await openCacheDatabase(boardCacheName(slug));
  if (doc.isDestroyed) {
    db?.close();
    return null;
  }
  if (!db) {
    onUnavailable();
    return null;
  }
  const cache = new BoardCache(db, doc, onUnavailable);
  exposeCacheForTests(cache);
  return cache;
}

export interface OpenBoard {
  board: BoardDoc;
  /**
   * The offline cache couldn't open or has detached (#68): the board works and syncs,
   * but changes made offline won't survive a reload.
   */
  cacheUnavailable: boolean;
}

/**
 * The board's Y.Doc, cached in IndexedDB (y-indexeddb's format, `boardCache.ts`) so it
 * survives a reload and works offline, and its Awareness. `useBoardSync` keeps both in
 * sync with everyone else on the board; edits made offline stay in the cache until it
 * reconnects. The doc, its awareness and its cache are destroyed together when the
 * board closes.
 */
export function useBoardDoc(slug: string): OpenBoard {
  const [cacheUnavailable, setCacheUnavailable] = useState(false);
  const [session] = useState(
    () => new BoardDocSession((doc) => attachCache(slug, doc, () => setCacheUnavailable(true))),
  );
  const board = useSyncExternalStore(session.subscribe, session.getSnapshot);

  useEffect(() => exposeBoardForTests(board), [board]);

  return { board, cacheUnavailable };
}
