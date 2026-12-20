import 'fake-indexeddb/auto';
import { forceCloseDatabase } from 'fake-indexeddb';
import { IndexeddbPersistence, PREFERRED_TRIM_SIZE } from 'y-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { attachBoardCache, type BoardCache } from './boardCache';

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
  vi.unstubAllGlobals();
});

async function openCache(name: string, doc = new Y.Doc()) {
  const onUnavailable = vi.fn();
  const cache = await attachBoardCache(name, doc, onUnavailable);
  if (!cache) throw new Error('could not open');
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

/** Opens the database as another tab would. */
function openRaw(name: string, version?: number): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name, version);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('open failed'));
  });
}

/** The number of updates stored. */
async function storedCount(name: string): Promise<number> {
  const db = await openRaw(name);
  const count = await new Promise<number>((resolve) => {
    const request = db.transaction('updates').objectStore('updates').count();
    request.onsuccess = () => resolve(request.result);
  });
  db.close();
  return count;
}

/** Resolves once every write queued on the store so far has completed. */
async function settled(name: string): Promise<void> {
  const db = await openRaw(name);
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

/** Makes the next explicit commit abort instead, as a quota error at commit does. */
function abortNextCommit() {
  return vi.spyOn(IDBTransaction.prototype, 'commit').mockImplementationOnce(function (
    this: IDBTransaction,
  ) {
    this.abort();
  });
}

/**
 * Makes the transaction of the `nth` `count` from now abort once that count succeeds:
 * after all its requests, as a quota error at commit does.
 */
function abortAfterCount(nth: number) {
  const realCount = IDBObjectStore.prototype.count;
  let calls = 0;
  return vi.spyOn(IDBObjectStore.prototype, 'count').mockImplementation(function (
    this: IDBObjectStore,
    ...args
  ) {
    const request = realCount.apply(this, args);
    if (++calls === nth) {
      const transaction = this.transaction;
      request.addEventListener('success', () => transaction.abort());
    }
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
    const loaded = await Promise.race([
      persistence.whenSynced.then(() => true),
      new Promise<false>((resolve) => setTimeout(() => resolve(false), 1000)),
    ]);
    expect(loaded).toBe(true);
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
    abortNextCommit();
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

  it('detaches when the initial load’s transaction aborts after its reads (quota at commit)', async () => {
    const name = freshName();
    // fetchUpdates counts last.
    abortAfterCount(1);
    const { cache, doc, onUnavailable } = await openCache(name);
    await expectDetachedAndEditing(name, cache, doc, onUnavailable);
  });

  it('applies nothing once closed, even a load in flight', async () => {
    const name = freshName();
    const first = await openCache(name);
    type(first.doc, 'cached');
    first.cache.destroy();
    const doc = new Y.Doc();
    const onUnavailable = vi.fn();
    const cache = await attachBoardCache(name, doc, onUnavailable);
    if (!cache) throw new Error('could not open');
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
    expect(cache.db.onclose).toBeNull();
    expect(cache.db.onversionchange).toBeNull();
    expect(await reopened(name)).toBe('last keystrokes');
  });

  describe('merging the stored updates', { timeout: 30_000 }, () => {
    beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }));
    afterEach(() => vi.useRealTimers());

    /**
     * How long a merge of the stored updates may take: a fraction of a second alone, but
     * past `vi.waitFor`'s 1 s default when other test runs share the CPU (issue 205). The
     * tests here get room for it past Vitest's 5 s default.
     */
    const MERGED = { timeout: 10_000 };

    /** Enough edits for y-indexeddb's trim. */
    function fill(doc: Y.Doc) {
      for (let i = 0; i < PREFERRED_TRIM_SIZE; i++) type(doc, 'x');
    }

    describe('with two tabs on one database', () => {
      /** Each tab types into a text of its own, so a reopen shows whose edits survived. */
      const typeAs = (doc: Y.Doc, tab: string, text: string) => doc.getText(tab).insert(0, text);
      const fillAs = (doc: Y.Doc, tab: string) => {
        for (let i = 0; i < PREFERRED_TRIM_SIZE; i++) typeAs(doc, tab, tab);
      };

      /** What a new session finds of each tab's text. */
      async function reopenedTabs(name: string) {
        const { cache, doc } = await openCache(name);
        cache.destroy();
        return { a: doc.getText('a').toString(), b: doc.getText('b').toString() };
      }

      async function twoTabs() {
        const name = freshName();
        const a = await openCache(name);
        const b = await openCache(name);
        return { name, a, b };
      }

      it('keeps what the other tab wrote before the merge started', async () => {
        const { name, a, b } = await twoTabs();
        typeAs(b.doc, 'b', 'from b');
        await settled(name);
        fillAs(a.doc, 'a');
        await vi.advanceTimersByTimeAsync(1000);
        await vi.waitFor(() => expect(a.cache._dbsize).toBeLessThan(3), MERGED);
        a.cache.destroy();
        b.cache.destroy();
        expect(await reopenedTabs(name)).toEqual({
          a: 'a'.repeat(PREFERRED_TRIM_SIZE),
          b: 'from b',
        });
      });

      it('keeps what the other tab writes while the merge is under way', async () => {
        const { name, a, b } = await twoTabs();
        fillAs(a.doc, 'a');
        await settled(name);
        const transactions = countTransactions();
        await vi.advanceTimersByTimeAsync(1000);
        // The merge's transaction is open; the other tab's write queues behind it.
        expect(transactions).toHaveBeenCalledOnce();
        typeAs(b.doc, 'b', 'during the merge');
        await vi.waitFor(() => expect(a.cache._dbsize).toBeLessThan(3), MERGED);
        await settled(name);
        a.cache.destroy();
        b.cache.destroy();
        expect(await reopenedTabs(name)).toEqual({
          a: 'a'.repeat(PREFERRED_TRIM_SIZE),
          b: 'during the merge',
        });
      });

      it('keeps both tabs’ edits when both merge at once', async () => {
        const { name, a, b } = await twoTabs();
        fillAs(a.doc, 'a');
        fillAs(b.doc, 'b');
        await vi.advanceTimersByTimeAsync(1000);
        await vi.waitFor(() => {
          expect(a.cache._dbsize).toBeLessThan(5);
          expect(b.cache._dbsize).toBeLessThan(5);
        }, MERGED);
        await settled(name);
        a.cache.destroy();
        b.cache.destroy();
        expect(await reopenedTabs(name)).toEqual({
          a: 'a'.repeat(PREFERRED_TRIM_SIZE),
          b: 'b'.repeat(PREFERRED_TRIM_SIZE),
        });
      });
    });

    it('merges them into one after many edits, losing nothing', async () => {
      const name = freshName();
      const { cache, doc } = await openCache(name);
      fill(doc);
      await vi.advanceTimersByTimeAsync(1000);
      await vi.waitFor(() => expect(cache._dbsize).toBeLessThan(3), MERGED);
      cache.destroy();
      expect(await reopened(name)).toBe('x'.repeat(PREFERRED_TRIM_SIZE));
    });

    it('detaches when merging fails, leaving the stored updates as they were', async () => {
      const name = freshName();
      const { cache, doc, onUnavailable } = await openCache(name);
      fill(doc);
      await settled(name);
      // The merge's own count, after its load's.
      abortAfterCount(2);
      await vi.advanceTimersByTimeAsync(1000);
      await vi.waitFor(() => expect(onUnavailable).toHaveBeenCalledOnce());
      expect(await reopened(name)).toBe('x'.repeat(PREFERRED_TRIM_SIZE));
      await expectDetachedAndEditing(name, cache, doc, onUnavailable);
    });

    it('detaches when starting a merge throws (the connection is closing)', async () => {
      const name = freshName();
      const { cache, doc, onUnavailable } = await openCache(name);
      fill(doc);
      vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementationOnce(() => {
        throw new DOMException('The database connection is closing.', 'InvalidStateError');
      });
      await vi.advanceTimersByTimeAsync(1000);
      await expectDetachedAndEditing(name, cache, doc, onUnavailable);
    });

    it('writes nothing from a merge still loading when it closes', async () => {
      const name = freshName();
      const { cache, doc } = await openCache(name);
      fill(doc);
      await settled(name);
      const before = await storedCount(name);
      const transactions = countTransactions();
      await vi.advanceTimersByTimeAsync(1000);
      // The merge has started loading: close before that completes.
      expect(transactions).toHaveBeenCalledOnce();
      cache.destroy();
      await settled(name);
      expect(await storedCount(name)).toBe(before);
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

describe('BoardCache replacing what was stored (issue 148)', () => {
  /** A doc holding just `text`, as the gateway's state fetched after a refusal. */
  function serverDoc(text: string) {
    const doc = new Y.Doc();
    type(doc, text);
    return doc;
  }

  async function replaceWith(name: string, doc: Y.Doc, previous: BoardCache | null) {
    const onUnavailable = vi.fn();
    const cache = await attachBoardCache(name, doc, onUnavailable, { previous });
    if (!cache) throw new Error('could not open');
    await cache.loaded;
    return { cache, doc, onUnavailable };
  }

  it('loads nothing stored, and leaves only the new doc for the next session', async () => {
    const name = freshName();
    const old = await openCache(name);
    type(old.doc, 'refused ');
    old.cache.destroy();

    const { cache, doc, onUnavailable } = await replaceWith(name, serverDoc('server'), old.cache);
    expect(doc.getText('note').toString()).toBe('server');
    type(doc, 'later ');
    cache.destroy();
    expect(await reopened(name)).toBe('later server');
    expect(onUnavailable).not.toHaveBeenCalled();
  });

  it('removes writes the previous cache still had queued', async () => {
    const name = freshName();
    const old = await openCache(name);
    type(old.doc, 'refused ');
    // No wait for the write: the replacement's transaction comes after it.
    old.cache.destroy();
    const { cache } = await replaceWith(name, serverDoc('server'), old.cache);
    cache.destroy();
    expect(await reopened(name)).toBe('server');
  });

  it('merges the stored updates later as usual', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const name = freshName();
      const old = await openCache(name);
      type(old.doc, 'refused ');
      old.cache.destroy();
      const { cache, doc } = await replaceWith(name, serverDoc('server'), old.cache);
      expect(cache._dbsize).toBe(1);
      for (let i = 0; i < PREFERRED_TRIM_SIZE; i++) type(doc, 'x');
      await vi.advanceTimersByTimeAsync(1000);
      await vi.waitFor(() => expect(cache._dbsize).toBe(1));
      cache.destroy();
      expect(await reopened(name)).toBe(`${'x'.repeat(PREFERRED_TRIM_SIZE)}server`);
    } finally {
      vi.useRealTimers();
    }
  });

  /** Text typed by another tab of the same board, into a text of its own. */
  const typeAsOther = (doc: Y.Doc, text: string) => doc.getText('other').insert(0, text);

  /** What a new session finds of this tab's text and the other tab's. */
  async function reopenedBoth(name: string) {
    const { cache, doc } = await openCache(name);
    cache.destroy();
    return { note: doc.getText('note').toString(), other: doc.getText('other').toString() };
  }

  it('keeps what another tab stored after the previous cache loaded', async () => {
    const name = freshName();
    const old = await openCache(name);
    const otherTab = await openCache(name);
    // Offline edits in the other tab, not synced yet: only the cache holds them.
    typeAsOther(otherTab.doc, 'offline in b ');
    type(old.doc, 'refused ');
    old.cache.destroy();
    const { cache } = await replaceWith(name, serverDoc('server'), old.cache);
    typeAsOther(otherTab.doc, 'later in b ');
    cache.destroy();
    otherTab.cache.destroy();
    expect(await reopenedBoth(name)).toEqual({
      note: 'server',
      other: 'later in b offline in b ',
    });
  });

  it('deletes what another tab stored before the previous cache loaded it (it is in that tab’s doc)', async () => {
    const name = freshName();
    const otherTab = await openCache(name);
    typeAsOther(otherTab.doc, 'early in b ');
    await settled(name);
    const old = await openCache(name);
    expect(old.doc.getText('other').toString()).toBe('early in b ');
    type(old.doc, 'refused ');
    old.cache.destroy();
    const { cache } = await replaceWith(name, serverDoc('server'), old.cache);
    cache.destroy();
    expect(await reopenedBoth(name)).toEqual({ note: 'server', other: '' });
    // Still in the other tab's doc, which its next merge stores again.
    expect(otherTab.doc.getText('other').toString()).toBe('early in b ');
    otherTab.cache.destroy();
  });

  it('deletes what the previous cache merged, and what it wrote after', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const name = freshName();
      const old = await openCache(name);
      for (let i = 0; i < PREFERRED_TRIM_SIZE; i++) type(old.doc, 'x');
      await vi.advanceTimersByTimeAsync(1000);
      await vi.waitFor(() => expect(old.cache._dbsize).toBe(1));
      type(old.doc, 'refused ');
      old.cache.destroy();
      const { cache } = await replaceWith(name, serverDoc('server'), old.cache);
      cache.destroy();
      expect(await reopened(name)).toBe('server');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps what the previous cache read but closed before applying', async () => {
    const name = freshName();
    const otherTab = await openCache(name);
    typeAsOther(otherTab.doc, 'in b ');
    await settled(name);
    const old = await attachBoardCache(name, new Y.Doc(), vi.fn());
    if (!old) throw new Error('could not open');
    old.destroy();
    await old.loaded;
    expect(old.doc.getText('other').toString()).toBe('');
    const { cache } = await replaceWith(name, serverDoc('server'), old);
    cache.destroy();
    otherTab.cache.destroy();
    expect(await reopenedBoth(name)).toEqual({ note: 'server', other: 'in b ' });
  });

  it('deletes nothing when there was no previous cache', async () => {
    const name = freshName();
    const earlier = await openCache(name);
    typeAsOther(earlier.doc, 'stored ');
    earlier.cache.destroy();
    const { cache } = await replaceWith(name, serverDoc('server'), null);
    cache.destroy();
    expect(await reopenedBoth(name)).toEqual({ note: 'server', other: 'stored ' });
  });

  it('detaches, and still settles, when the replacement aborts', async () => {
    const name = freshName();
    const old = await openCache(name);
    type(old.doc, 'refused ');
    old.cache.destroy();
    abortNextCommit();
    const { cache, doc, onUnavailable } = await replaceWith(name, serverDoc('server'), old.cache);
    expect(doc.getText('note').toString()).toBe('server');
    await expectDetachedAndEditing(name, cache, doc, onUnavailable);
  });
});

describe('attachBoardCache', () => {
  it('stays in memory, and says so, without IndexedDB', async () => {
    vi.stubGlobal('indexedDB', undefined);
    const onUnavailable = vi.fn();
    expect(await attachBoardCache(freshName(), new Y.Doc(), onUnavailable)).toBeNull();
    expect(onUnavailable).toHaveBeenCalledOnce();
  });

  it('stays in memory, and says so, when reading indexedDB throws (an opaque origin)', async () => {
    const real = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
    if (!real) throw new Error('fake-indexeddb is not installed');
    Object.defineProperty(globalThis, 'indexedDB', {
      configurable: true,
      get() {
        throw new DOMException('The operation is insecure.', 'SecurityError');
      },
    });
    try {
      const onUnavailable = vi.fn();
      expect(await attachBoardCache(freshName(), new Y.Doc(), onUnavailable)).toBeNull();
      expect(onUnavailable).toHaveBeenCalledOnce();
    } finally {
      Object.defineProperty(globalThis, 'indexedDB', real);
    }
  });

  it('stays in memory, says so once, and closes the database when attaching throws after the open', async () => {
    const name = freshName();
    const doc = new Y.Doc();
    vi.spyOn(doc, 'on').mockImplementationOnce(() => {
      throw new Error('unexpected');
    });
    const onUnavailable = vi.fn();
    expect(await attachBoardCache(name, doc, onUnavailable)).toBeNull();
    expect(onUnavailable).toHaveBeenCalledOnce();
    expect(await deletesUnblocked(name)).toBe(true);
    expect(() => type(doc, 'still editing')).not.toThrow();
  });

  it('stays in memory, and says so, when storage is disabled (open throws)', async () => {
    vi.spyOn(indexedDB, 'open').mockImplementationOnce(() => {
      throw new DOMException('Storage is disabled', 'SecurityError');
    });
    const onUnavailable = vi.fn();
    expect(await attachBoardCache(freshName(), new Y.Doc(), onUnavailable)).toBeNull();
    expect(onUnavailable).toHaveBeenCalledOnce();
  });

  it('stays in memory, and says so, when the open request errors (handled)', async () => {
    const event = new Event('error', { cancelable: true });
    const request = { error: new DOMException('Quota exceeded', 'QuotaExceededError') } as {
      onerror?: (event: Event) => void;
    };
    vi.spyOn(indexedDB, 'open').mockImplementationOnce(() => {
      setTimeout(() => request.onerror?.(event));
      return request as unknown as IDBOpenDBRequest;
    });
    const onUnavailable = vi.fn();
    expect(await attachBoardCache(freshName(), new Y.Doc(), onUnavailable)).toBeNull();
    expect(event.defaultPrevented).toBe(true);
    expect(onUnavailable).toHaveBeenCalledOnce();
  });

  it('closes a connection that opens after the board closed (a blocked open)', async () => {
    const name = freshName();
    // Another tab holds the database and ignores a third tab's delete, which waits.
    const blocker = await openRaw(name);
    const deleting = indexedDB.deleteDatabase(name);
    await new Promise((resolve) => (deleting.onblocked = resolve));
    const doc = new Y.Doc();
    const onUnavailable = vi.fn();
    const attached = attachBoardCache(name, doc, onUnavailable);
    type(doc, 'editing meanwhile');
    doc.destroy();
    blocker.close();
    await new Promise((resolve) => (deleting.onsuccess = resolve));
    expect(await attached).toBeNull();
    expect(onUnavailable).not.toHaveBeenCalled();
    expect(await deletesUnblocked(name)).toBe(true);
  });
});
