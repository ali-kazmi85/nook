import { fetchUpdates, PREFERRED_TRIM_SIZE, type IndexeddbPersistence } from 'y-indexeddb';
import * as Y from 'yjs';

/** y-indexeddb 9.0.12's stores (pinned): every update under an auto-increment key. */
const UPDATES = 'updates';
const CUSTOM = 'custom';
/** y-indexeddb's own delay before merging the stored updates into one. */
const TRIM_DELAY_MS = 1000;

/**
 * Caches `doc` in the database `name`, or resolves to null (the board stays in memory)
 * when it can't: no IndexedDB, storage disabled (private modes, or an `indexedDB`
 * getter that throws in an opaque origin), an open error (quota, corruption, version),
 * or anything else that throws before the cache is attached. `onUnavailable` hears
 * about that exactly once, or about the cache detaching later; not about the board
 * closing first. It never rejects. An open queued behind another tab's delete or
 * upgrade (blocked) just waits, and the board doesn't wait for it: if the board has
 * closed by the time it opens, the connection is closed again.
 *
 * With `replacing`, `doc` is stored in place of what the previous cache (null if it
 * never opened) loaded or wrote, rather than loading the cache (issue 148).
 */
export async function attachBoardCache(
  name: string,
  doc: Y.Doc,
  onUnavailable: () => void,
  replacing?: Replacing,
): Promise<BoardCache | null> {
  let db: IDBDatabase | null = null;
  try {
    db = typeof indexedDB === 'undefined' ? null : await openCacheDatabase(name);
    if (db && !doc.isDestroyed) return new BoardCache(db, doc, onUnavailable, replacing);
  } catch (error) {
    console.warn('The offline copy of this board is unavailable:', error);
  }
  db?.close();
  if (!doc.isDestroyed) onUnavailable();
  return null;
}

/**
 * Opens (creating if needed) a cache database, or resolves to null. A new database
 * gets y-indexeddb's stores, so caches written by y-indexeddb itself (before #68)
 * load, and the other way round.
 */
function openCacheDatabase(name: string): Promise<IDBDatabase | null> {
  return new Promise((resolve) => {
    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.open(name);
    } catch {
      resolve(null);
      return;
    }
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(UPDATES)) {
        db.createObjectStore(UPDATES, { autoIncrement: true });
      }
      if (!db.objectStoreNames.contains(CUSTOM)) db.createObjectStore(CUSTOM);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = (event) => {
      // Handled here: without this, Firefox reports the failed open as uncaught.
      event.preventDefault();
      resolve(null);
    };
  });
}

/** The cache a new one replaces, after the gateway refused a change (issue 148). */
export interface Replacing {
  /** Null when there was none: it never opened. */
  previous: BoardCache | null;
}

/** What y-indexeddb's `fetchUpdates` reads and writes on the persistence it is given. */
type FetchTarget = Pick<IndexeddbPersistence, 'db' | 'doc' | '_dbref' | '_dbsize' | '_destroyed'>;

/**
 * Keeps a doc in an open cache database, in y-indexeddb's format, and detaches itself
 * the moment the database can't be trusted, so the board carries on in memory (#68).
 *
 * `IndexeddbPersistence` itself can't do this, even subclassed: its open, initial load
 * and writes start promise chains that nothing can catch, and its update listener
 * throws into whoever edits the doc once the connection is closed. This reuses its
 * load (`fetchUpdates`, which returns its whole chain) and writes the rest itself:
 * every write is a transaction of its own whose abort detaches the cache, and nothing
 * thrown while writing leaves the doc's `update` listener.
 *
 * A cache made to replace the previous one (after the gateway refused a change its doc
 * held, issue 148) loads nothing: in one transaction it deletes every update the
 * previous cache loaded or wrote, which is all its doc held, and stores the new doc's
 * state, so a reload can't bring the refused change back. Updates other tabs stored
 * since the previous cache last loaded survive. Read-write transactions on a store run
 * in the order they were made, also across connections, so the deletion runs once the
 * writes the previous cache queued have landed and their keys are known.
 *
 * Once detached it never writes or applies anything again, and it isn't re-attached
 * for this doc. The next page load opens the cache afresh; what it holds then merges
 * into the doc as Yjs updates, so it can't overwrite anything newer.
 */
export class BoardCache implements FetchTarget {
  readonly doc: Y.Doc;
  readonly db: IDBDatabase;
  /** Read and written by `fetchUpdates`: the first key not yet loaded, and the store's size. */
  _dbref = 0;
  _dbsize = 0;
  /** Detached: `fetchUpdates` applies nothing more to the doc once this is set. */
  _destroyed = false;
  /** Settles once the stored updates are applied to the doc, or the cache detached. */
  readonly loaded: Promise<void>;
  private trimTimer: ReturnType<typeof setTimeout> | null = null;
  /** Every update stored under a lower key has been applied to the doc. */
  private loadedBelow = 0;
  /** Keys of the updates this cache stored at or above `loadedBelow`. */
  private written: number[] = [];

  constructor(
    db: IDBDatabase,
    doc: Y.Doc,
    private readonly onUnavailable: () => void,
    replacing?: Replacing,
  ) {
    this.db = db;
    this.doc = doc;
    // Closed abnormally by the browser (storage cleared, an idle Safari connection).
    db.onclose = () => this.fail(new DOMException('The connection was closed', 'AbortError'));
    // Another tab deletes or upgrades the database: let it, at once.
    db.onversionchange = () =>
      this.fail(new DOMException('The database is changing in another tab', 'AbortError'));
    doc.on('update', this.store);
    this.loaded = this.guard(() =>
      replacing
        ? this.replaceStored(replacing.previous)
        : this.load((store) => {
            this.watch(store.transaction);
            // As y-indexeddb does: what the doc got before loading is stored too.
            this.add(store, Y.encodeStateAsUpdate(doc));
          }).then(() => undefined),
    );
  }

  /**
   * Deletes, in `store`'s transaction, every update this cache loaded into its doc or
   * stored itself: everything its doc held, and nothing others stored since it loaded.
   */
  deleteKnown(store: IDBObjectStore): void {
    store.delete(IDBKeyRange.upperBound(this.loadedBelow, true));
    for (const key of this.written) store.delete(key);
  }

  get detached(): boolean {
    return this._destroyed;
  }

  /** Closes the cache with the board. Writes already queued still complete. */
  destroy(): void {
    if (!this._destroyed) this.close();
  }

  private readonly store = (update: Uint8Array, origin: unknown): void => {
    if (origin === this) return;
    try {
      const transaction = this.db.transaction(UPDATES, 'readwrite');
      this.watch(transaction);
      this.add(transaction.objectStore(UPDATES), update);
      // Without waiting for auto-commit, so a navigation right after an edit keeps it.
      transaction.commit();
    } catch (error) {
      this.fail(error);
      return;
    }
    if (++this._dbsize >= PREFERRED_TRIM_SIZE) this.scheduleTrim();
  };

  /** Stores `update`, remembering its key. */
  private add(store: IDBObjectStore, update: Uint8Array): void {
    const request = store.add(update);
    // The store's keys are its own auto-increment numbers.
    request.onsuccess = () => this.written.push(Number(request.result));
  }

  /**
   * `fetchUpdates`, keeping track of what reached the doc: its key range moves on even
   * when the cache detached before applying what it read.
   */
  private load(beforeApply?: (store: IDBObjectStore) => void): Promise<IDBObjectStore> {
    let applied = false;
    return fetchUpdates(this.target(), (store) => {
      applied = true;
      beforeApply?.(store);
    }).then((store) => {
      if (applied) {
        this.loadedBelow = this._dbref;
        this.written = this.written.filter((key) => key >= this.loadedBelow);
      }
      return store;
    });
  }

  private scheduleTrim(): void {
    if (this.trimTimer !== null) clearTimeout(this.trimTimer);
    this.trimTimer = setTimeout(() => {
      this.trimTimer = null;
      void this.trim();
    }, TRIM_DELAY_MS);
  }

  /**
   * y-indexeddb's `storeState`, with its writes handled: loads what other tabs stored
   * meanwhile, then replaces every update loaded so far with the doc's whole state, in
   * one transaction, so an abort leaves the store as it was.
   */
  private trim(): Promise<void> {
    return this.guard(() =>
      this.load().then((store) => {
        if (this._destroyed) return;
        this.watch(store.transaction);
        this.add(store, Y.encodeStateAsUpdate(this.doc));
        store.delete(IDBKeyRange.upperBound(this._dbref, true));
        const counted = store.count();
        counted.onsuccess = () => {
          this._dbsize = counted.result;
        };
      }),
    );
  }

  /**
   * Deletes what `previous` loaded or wrote and stores the doc's state instead, in one
   * transaction. Its first request succeeds only once the writes `previous` queued have
   * landed, so their keys are known by then.
   */
  private replaceStored(previous: BoardCache | null): Promise<void> {
    const transaction = this.db.transaction(UPDATES, 'readwrite');
    this.watch(transaction);
    const store = transaction.objectStore(UPDATES);
    store.count().onsuccess = () => {
      previous?.deleteKnown(store);
      this.add(store, Y.encodeStateAsUpdate(this.doc));
      const counted = store.count();
      counted.onsuccess = () => {
        this._dbsize = counted.result;
      };
      transaction.commit();
    };
    return new Promise((resolve) => {
      transaction.addEventListener('complete', () => resolve());
      // `watch` has detached the cache.
      transaction.addEventListener('abort', () => resolve());
    });
  }

  /** A failed request aborts its transaction; a failed commit (quota) does too. */
  private watch(transaction: IDBTransaction): void {
    transaction.onabort = () =>
      this.fail(transaction.error ?? new DOMException('A cache write was aborted', 'AbortError'));
  }

  /** Runs a cache operation; anything it throws or rejects with detaches the cache. */
  private guard(operation: () => Promise<void>): Promise<void> {
    try {
      return operation().catch((error: unknown) => this.fail(error));
    } catch (error) {
      this.fail(error);
      return Promise.resolve();
    }
  }

  private fail(error: unknown): void {
    if (this._destroyed) return;
    this.close();
    console.warn('The offline copy of this board is unavailable:', error);
    this.onUnavailable();
  }

  private close(): void {
    this._destroyed = true;
    if (this.trimTimer !== null) clearTimeout(this.trimTimer);
    this.trimTimer = null;
    this.doc.off('update', this.store);
    this.db.onclose = null;
    this.db.onversionchange = null;
    this.db.close();
  }

  /** `fetchUpdates` is typed for an `IndexeddbPersistence`, but reads only `FetchTarget`. */
  private target(): IndexeddbPersistence {
    return this as FetchTarget as IndexeddbPersistence;
  }
}
