import 'fake-indexeddb/auto';
import { forceCloseDatabase } from 'fake-indexeddb';
import { IndexeddbPersistence, PREFERRED_TRIM_SIZE } from 'y-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { BoardCache, openCacheDatabase } from './boardCache';

/**
 * The board's IndexedDB cache against fake-indexeddb, with failures injected: a cache
 * failure never breaks editing, never rejects unhandled (Vitest fails the run on one),
 * and detaches the cache (#68).
 */

let names = 0;
const freshName = () => `nook:board:cache-test-${++names}`;
const tick = () => new Promise((resolve) => setTimeout(resolve));

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(async () => {
  // Let any stray promise reject inside the test: Vitest fails a run on an unhandled rejection.
  await tick();
  await tick();
  vi.restoreAllMocks();
});

async function openCache(name: string, doc = new Y.Doc()) {
  const db = await openCacheDatabase(name);
  if (!db) throw new Error('could not open');
  const onUnavailable = vi.fn();
  const cache = new BoardCache(db, doc, onUnavailable);
  await cache.loaded;
  return { cache, doc, onUnavailable };
}

/** Types into the doc's text, as the note editor does. */
const type = (doc: Y.Doc, text: string) => doc.getText('note').insert(0, text);

/** What a new session finds in the cache. */
async function reopened(name: string): Promise<string> {
  const { cache, doc } = await openCache(name);
  cache.destroy();
  return doc.getText('note').toString();
}

/** Resolves once every write queued on the store so far has completed. */
async function settled(name: string): Promise<void> {
  const db = await openCacheDatabase(name);
  if (!db) throw new Error('could not open');
  await new Promise<void>((resolve) => {
    const transaction = db.transaction('updates', 'readwrite');
    transaction.oncomplete = () => resolve();
  });
  db.close();
}

/** True when nothing holds the database open: deleting it isn't blocked. */
function deletesUnblocked(name: string): Promise<boolean> {
  return new Promise((resolve) => {
    const request = indexedDB.deleteDatabase(name);
    request.onblocked = () => resolve(false);
    request.onsuccess = () => resolve(true);
  });
}

/** Counts the transactions opened from now on. */
const countTransactions = () => vi.spyOn(IDBDatabase.prototype, 'transaction').mockClear();

/** Makes the next `add` fail as a full quota does: the request errors, aborting its transaction. */
function failNextAddRequest() {
  const realAdd = IDBObjectStore.prototype.add;
  const add = vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementationOnce(function (
    this: IDBObjectStore,
    value,
  ) {
    // Key 1 is taken (the state stored at load), so this add errors (ConstraintError).
    return realAdd.call(this, value, 1);
  });
  return add;
}

/** Makes the next `add`'s transaction abort, as a quota error at commit does. */
function abortNextAdd() {
  const realAdd = IDBObjectStore.prototype.add;
  return vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementationOnce(function (
    this: IDBObjectStore,
    value,
  ) {
    const request = realAdd.call(this, value);
    this.transaction.abort();
    return request;
  });
}

/** Expects the cache detached: told once, connection closed, and edits still apply. */
async function expectDetachedAndEditing(
  name: string,
  cache: BoardCache,
  doc: Y.Doc,
  onUnavailable: () => void,
) {
  await vi.waitFor(() => expect(onUnavailable).toHaveBeenCalledOnce());
  expect(cache.detached).toBe(true);
  const transactions = countTransactions();
  expect(() => type(doc, 'more ')).not.toThrow();
  expect(doc.getText('note').toString()).toContain('more ');
  expect(transactions).not.toHaveBeenCalled();
  expect(await deletesUnblocked(name)).toBe(true);
}

describe('BoardCache', () => {
  it('stores every edit, and the next session loads it', async () => {
    const name = freshName();
    const { cache, doc } = await openCache(name);
    type(doc, 'world');
    type(doc, 'hello ');
    cache.destroy();
    expect(await reopened(name)).toBe('hello world');
  });

  it('commits each edit at once instead of waiting for auto-commit', async () => {
    const name = freshName();
    const { cache, doc } = await openCache(name);
    const commit = vi.spyOn(IDBTransaction.prototype, 'commit');
    type(doc, 'a');
    type(doc, 'b');
    expect(commit).toHaveBeenCalledTimes(2);
    cache.destroy();
  });

  it('keeps y-indexeddb’s format, both ways', async () => {
    const name = freshName();
    const { cache, doc } = await openCache(name);
    type(doc, 'written here');
    cache.destroy();
    await settled(name);
    const theirs = new Y.Doc();
    const persistence = new IndexeddbPersistence(name, theirs);
    await persistence.whenSynced;
    expect(theirs.getText('note').toString()).toBe('written here');
    type(theirs, 'and there, ');
    await persistence.destroy();
    expect(await reopened(name)).toBe('and there, written here');
  });

  it('detaches when a write request fails (QuotaExceededError)', async () => {
    const name = freshName();
    const { cache, doc, onUnavailable } = await openCache(name);
    failNextAddRequest();
    expect(() => type(doc, 'typed ')).not.toThrow();
    await expectDetachedAndEditing(name, cache, doc, onUnavailable);
    expect(doc.getText('note').toString()).toBe('more typed ');
  });

  it('detaches when a write’s transaction aborts (quota at commit)', async () => {
    const name = freshName();
    const { cache, doc, onUnavailable } = await openCache(name);
    abortNextAdd();
    type(doc, 'typed ');
    await expectDetachedAndEditing(name, cache, doc, onUnavailable);
  });

  it('never throws into the edit when writing throws (connection closed)', async () => {
    const name = freshName();
    const { cache, doc, onUnavailable } = await openCache(name);
    vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementationOnce(() => {
      throw new DOMException('The database connection is closing.', 'InvalidStateError');
    });
    expect(() => type(doc, 'typed ')).not.toThrow();
    expect(doc.getText('note').toString()).toBe('typed ');
    await expectDetachedAndEditing(name, cache, doc, onUnavailable);
  });

  it('detaches when the browser closes the connection', async () => {
    const name = freshName();
    const { cache, doc, onUnavailable } = await openCache(name);
    // Typed for the class, not an instance: fake-indexeddb's own typing slip.
    forceCloseDatabase(cache.db as never);
    await expectDetachedAndEditing(name, cache, doc, onUnavailable);
  });

  it('lets another tab delete the database, and detaches', async () => {
    const name = freshName();
    const { cache, doc, onUnavailable } = await openCache(name);
    expect(await deletesUnblocked(name)).toBe(true);
    await expectDetachedAndEditing(name, cache, doc, onUnavailable);
  });

  it('lets another tab upgrade the database, and detaches', async () => {
    const name = freshName();
    const { cache, doc, onUnavailable } = await openCache(name);
    const upgraded = await new Promise<IDBDatabase | 'blocked'>((resolve) => {
      const request = indexedDB.open(name, 2);
      request.onblocked = () => resolve('blocked');
      request.onsuccess = () => resolve(request.result);
    });
    expect(upgraded).not.toBe('blocked');
    if (upgraded !== 'blocked') upgraded.close();
    await expectDetachedAndEditing(name, cache, doc, onUnavailable);
  });

  it('detaches when the initial load can’t read the cache', async () => {
    const name = freshName();
    const first = await openCache(name);
    type(first.doc, 'cached');
    first.cache.destroy();
    const realGetAll = IDBObjectStore.prototype.getAll;
    vi.spyOn(IDBObjectStore.prototype, 'getAll').mockImplementationOnce(function (
      this: IDBObjectStore,
      ...args
    ) {
      const request = realGetAll.apply(this, args);
      this.transaction.abort();
      return request;
    });
    const { cache, doc, onUnavailable } = await openCache(name);
    expect(doc.getText('note').toString()).toBe('');
    await expectDetachedAndEditing(name, cache, doc, onUnavailable);
  });

  it('detaches when the initial load can’t store the doc’s state', async () => {
    const name = freshName();
    const doc = new Y.Doc();
    type(doc, 'from the server ');
    abortNextAdd();
    const { cache, onUnavailable } = await openCache(name, doc);
    await expectDetachedAndEditing(name, cache, doc, onUnavailable);
  });

  it('applies nothing once closed, even a load in flight', async () => {
    const name = freshName();
    const first = await openCache(name);
    type(first.doc, 'cached');
    first.cache.destroy();
    const db = await openCacheDatabase(name);
    if (!db) throw new Error('could not open');
    const doc = new Y.Doc();
    const onUnavailable = vi.fn();
    const cache = new BoardCache(db, doc, onUnavailable);
    cache.destroy();
    await cache.loaded;
    await settled(name);
    expect(doc.getText('note').toString()).toBe('');
  });

  it('closes normally without a notice, keeping writes already queued', async () => {
    const name = freshName();
    const { cache, doc, onUnavailable } = await openCache(name);
    type(doc, 'last keystrokes');
    cache.destroy();
    const transactions = countTransactions();
    type(doc, ' after close');
    expect(transactions).not.toHaveBeenCalled();
    expect(onUnavailable).not.toHaveBeenCalled();
    expect(await reopened(name)).toBe('last keystrokes');
  });

  describe('merging the stored updates', () => {
    beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }));
    afterEach(() => vi.useRealTimers());

    /** Enough edits for y-indexeddb's trim. */
    function fill(doc: Y.Doc) {
      for (let i = 0; i < PREFERRED_TRIM_SIZE; i++) type(doc, 'x');
    }

    it('merges them into one after many edits, losing nothing', async () => {
      const name = freshName();
      const { cache, doc } = await openCache(name);
      fill(doc);
      await vi.advanceTimersByTimeAsync(1000);
      await vi.waitFor(() => expect(cache._dbsize).toBeLessThan(3));
      cache.destroy();
      expect(await reopened(name)).toBe('x'.repeat(PREFERRED_TRIM_SIZE));
    });

    it('detaches when merging fails, leaving the stored updates as they were', async () => {
      const name = freshName();
      const { cache, doc, onUnavailable } = await openCache(name);
      fill(doc);
      await settled(name);
      abortNextAdd();
      await vi.advanceTimersByTimeAsync(1000);
      await vi.waitFor(() => expect(onUnavailable).toHaveBeenCalledOnce());
      expect(await reopened(name)).toBe('x'.repeat(PREFERRED_TRIM_SIZE));
      await expectDetachedAndEditing(name, cache, doc, onUnavailable);
    });

    it('drops a pending merge when it closes', async () => {
      const name = freshName();
      const { cache, doc } = await openCache(name);
      fill(doc);
      cache.destroy();
      const transactions = countTransactions();
      await vi.advanceTimersByTimeAsync(1000);
      expect(transactions).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});

describe('openCacheDatabase', () => {
  it('resolves to null when storage is disabled', async () => {
    vi.spyOn(indexedDB, 'open').mockImplementationOnce(() => {
      throw new DOMException('Storage is disabled', 'SecurityError');
    });
    expect(await openCacheDatabase(freshName())).toBeNull();
  });

  it('resolves to null, handled, when the open request errors', async () => {
    const event = new Event('error', { cancelable: true });
    const request = { error: new DOMException('Quota exceeded', 'QuotaExceededError') } as {
      onerror?: (event: Event) => void;
    };
    vi.spyOn(indexedDB, 'open').mockImplementationOnce(() => {
      setTimeout(() => request.onerror?.(event));
      return request as unknown as IDBOpenDBRequest;
    });
    expect(await openCacheDatabase(freshName())).toBeNull();
    expect(event.defaultPrevented).toBe(true);
  });
});
