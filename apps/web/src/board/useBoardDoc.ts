import { useEffect, useState, useSyncExternalStore } from 'react';
import type * as Y from 'yjs';
import { exposeBoardForTests, exposeCacheForTests } from '@/canvas/testHooks';
import { attachBoardCache } from './boardCache';
import { BoardDocSession, type BoardDoc, type DocAttachment } from './boardDocSession';
import { boardCacheName } from './cacheName';

/**
 * Caches the doc in IndexedDB, or resolves to null (in memory only) when it can't.
 * With `replace`, the doc overwrites the cached copy instead of loading it.
 */
async function attachCache(
  slug: string,
  doc: Y.Doc,
  replace: boolean,
  onUnavailable: () => void,
): Promise<DocAttachment | null> {
  const cache = await attachBoardCache(boardCacheName(slug), doc, onUnavailable, replace);
  if (cache) exposeCacheForTests(cache);
  return cache;
}

export interface OpenBoard {
  board: BoardDoc;
  /**
   * The offline cache couldn't open or has detached (#68): the board works and syncs,
   * but changes made offline won't survive a reload.
   */
  cacheUnavailable: boolean;
  /**
   * Swaps in a doc holding the gateway's state after it refused a change (issue 148): the
   * board's doc, presence and cached copy are replaced by it.
   */
  replaceDoc: (doc: Y.Doc) => void;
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
    () =>
      new BoardDocSession((doc, replace) =>
        attachCache(slug, doc, replace, () => setCacheUnavailable(true)),
      ),
  );
  const board = useSyncExternalStore(session.subscribe, session.getSnapshot);

  useEffect(() => exposeBoardForTests(board), [board]);

  return { board, cacheUnavailable, replaceDoc: session.replace };
}
