import { useEffect, useState } from 'react';
import { IndexeddbPersistence } from 'y-indexeddb';
import * as Y from 'yjs';
import { exposeDocForTests, exposePersistenceForTests } from '@/canvas/testHooks';

/** IndexedDB database holding this browser's copy of a board. */
export function boardCacheName(slug: string): string {
  return `nook:board:${slug}`;
}

/**
 * The board's Y.Doc, cached in IndexedDB (y-indexeddb) so it survives a reload and
 * works offline. Until the sync client (#20) connects it, this local copy is the
 * whole board.
 */
export function useBoardDoc(slug: string): Y.Doc {
  const [doc] = useState(() => new Y.Doc());

  useEffect(() => {
    const persistence = new IndexeddbPersistence(boardCacheName(slug), doc);
    exposePersistenceForTests(persistence);
    return () => {
      void persistence.destroy();
    };
  }, [doc, slug]);

  useEffect(() => exposeDocForTests(doc), [doc]);

  return doc;
}
