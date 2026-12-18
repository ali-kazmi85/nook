import { getObjectsSorted, type BoardObject } from '@nook/shared';
import type { Page } from '@playwright/test';
import * as Y from 'yjs';
import { boardCacheName } from '../src/board/cacheName';

/**
 * A participant's board as their page holds it. Builds made for e2e expose the doc
 * through `window.__nookTest`. A deployed build has no test hooks (#67), so there the
 * doc is read back from the board's IndexedDB cache (`boardCache.ts`, y-indexeddb's
 * format), which stores every change the doc gets, local or remote, as it happens.
 */

interface TestHooks {
  objects(): BoardObject[];
  persisted(): Promise<void>;
}
type HookedWindow = Window & { __nookTest?: TestHooks };

/** The cache name of the board this page shows (`/b/<slug>`). */
function cacheName(page: Page): string {
  const slug = new URL(page.url()).pathname.split('/')[2];
  if (!slug) throw new Error(`not on a board: ${page.url()}`);
  return boardCacheName(decodeURIComponent(slug));
}

/** The board's objects, back to front. */
export async function boardObjects(page: Page): Promise<BoardObject[]> {
  const found = await page.evaluate(async (name) => {
    const hooks = (window as unknown as HookedWindow).__nookTest;
    if (hooks) return { objects: hooks.objects() };
    // Never create the cache: the board would then find it without its stores.
    if (!(await indexedDB.databases()).some((db) => db.name === name)) return { updates: [] };
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(name);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error('IndexedDB error'));
    });
    try {
      const updates = await new Promise<Uint8Array[]>((resolve, reject) => {
        const request = db.transaction('updates', 'readonly').objectStore('updates').getAll();
        request.onsuccess = () => resolve(request.result as Uint8Array[]);
        request.onerror = () => reject(request.error ?? new Error('IndexedDB error'));
      });
      return { updates: updates.map((update) => Array.from(update)) };
    } finally {
      db.close();
    }
  }, cacheName(page));
  if ('objects' in found) return found.objects;
  const doc = new Y.Doc();
  for (const update of found.updates) Y.applyUpdate(doc, Uint8Array.from(update));
  return getObjectsSorted(doc);
}

/** Resolves once every doc change so far is written to the IndexedDB cache. */
export async function boardPersisted(page: Page): Promise<void> {
  await page.evaluate(async (name) => {
    const hooks = (window as unknown as HookedWindow).__nookTest;
    if (hooks) return hooks.persisted();
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(name);
      request.onupgradeneeded = () => request.transaction?.abort();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error('The board has no cache'));
    });
    // Read-write transactions on a store run in the order they were made, across
    // connections too, so this empty one completes after every write queued before it.
    try {
      await new Promise<void>((resolve, reject) => {
        const transaction = db.transaction('updates', 'readwrite');
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(transaction.error ?? new Error('IndexedDB error'));
      });
    } finally {
      db.close();
    }
  }, cacheName(page));
}
